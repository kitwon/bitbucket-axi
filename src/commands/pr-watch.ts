import { AxiError } from "axi-sdk-js";
import {
  BitbucketHttpError,
  bitbucketRequest,
  isObject,
  type Json,
  type JsonObject,
} from "../client.js";
import type { RepoContext } from "../context.js";
import { compact, nestedText, number, object, repoHint, repoPath, text } from "./utils.js";

const PAGE_SIZE = 100;
const DEFAULT_RETRY_AFTER_SECONDS = 30;
const PR_STATES = new Set(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]);

export interface WatchOptions {
  intervalSeconds: number;
  timeoutSeconds: number;
  selector?: string;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  progress?: (line: string) => void;
}

export interface WatchOutcome {
  output: JsonObject;
  exitCode: number;
}

type WatchReason =
  | "success"
  | "failed"
  | "error"
  | "stopped"
  | "expired"
  | "unknown"
  | "conflicting"
  | "selector-required"
  | "pending"
  | "no-matching-pipeline"
  | "identity-unresolved"
  | "unconfirmed"
  | "pr-closed"
  | "rate-limited"
  | "interrupted";

type ResultKind = "pass" | "fail" | "pending" | "inconclusive";

interface Evaluation {
  reason: WatchReason;
  terminal: boolean;
}

interface SelectedPipeline {
  selector: string;
  build: number;
  uuid: string;
  state: string;
  result: string;
  url?: string;
  createdOn: string;
  conflict?: boolean;
}

// Stops the polling loop without losing the state gathered so far.
class EndWatch extends Error {
  constructor(readonly reason: WatchReason) {
    super(reason);
  }
}

// Watches one pipeline selector on the source commit of one pull request.
// Each scan selects the newest run for that selector; a rerun replaces the run
// it supersedes, and a new head starts a fresh selection. When several
// selectors qualify and the caller gave no --selector, the watch asks for one
// instead of guessing.
export async function watchPullRequest(
  ctx: RepoContext,
  id: number,
  options: WatchOptions,
): Promise<WatchOutcome> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const progress = options.progress ?? ((line: string) => process.stderr.write(`${line}\n`));
  const deadline = now() + options.timeoutSeconds * 1000;
  const prPath = `${repoPath(ctx)}/pullrequests/${id}`;

  let selected: SelectedPipeline | undefined;
  let selectedSelector = options.selector ?? "";
  let availableSelectors: string[] = [];
  const resolvedHeads = new Map<string, string>();
  let printedLabel = "";
  let rawHead = "";
  let fullHead = "";
  let sourceRepo = ctx.nwo;
  let headBranch = "";
  let prState = "";
  let prUrl = "";
  // A plausible PR pipeline on this commit that omitted its commit hash or PR
  // id cannot be confirmed or excluded, so it must never yield a pass.
  let ambiguous = 0;
  let scanned = false;
  let polls = 0;

  // Keeps every request inside the one watch deadline.
  const request = async (
    path: string,
    query?: Record<string, string | number | undefined>,
  ): Promise<Json> => {
    for (;;) {
      if (options.signal?.aborted) throw new EndWatch("interrupted");
      const budget = deadline - now();
      if (budget <= 0) throw new EndWatch(deadlineReason());
      const controller = new AbortController();
      const cancel = () => controller.abort();
      options.signal?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(cancel, Math.max(1, Math.floor(budget)));
      try {
        const payload = await bitbucketRequest(path, { query, signal: controller.signal });
        if (options.signal?.aborted) throw new EndWatch("interrupted");
        if (now() >= deadline) throw new EndWatch(deadlineReason());
        return payload;
      } catch (error) {
        if (error instanceof EndWatch) throw error;
        if (options.signal?.aborted) throw new EndWatch("interrupted");
        if (controller.signal.aborted) throw new EndWatch(deadlineReason());
        if (!(error instanceof BitbucketHttpError) || error.status !== 429) {
          if (now() >= deadline) throw new EndWatch(deadlineReason());
          throw error;
        }
        const wait = Math.max(1, error.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS);
        if (now() + wait * 1000 >= deadline) throw new EndWatch("rate-limited");
        progress(`rate limited by Bitbucket; retrying in ${wait}s`);
        await sleep(wait * 1000, options.signal);
        if (options.signal?.aborted) throw new EndWatch("interrupted");
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", cancel);
      }
    }
  };

  const deadlineReason = (): WatchReason => {
    if (selected && selected.state !== "completed") return "pending";
    if (ambiguous > 0) return "identity-unresolved";
    if (!scanned) return "unconfirmed";
    return selected ? "unconfirmed" : "no-matching-pipeline";
  };

  const finish = (reason: WatchReason): WatchOutcome => {
    const kind = kindFor(reason);
    const help = helpFor(reason, ctx, availableSelectors);
    const pipelines = selected
      ? [
          compact({
            selector: selectedSelector || options.selector,
            build: selected.build,
            uuid: selected.uuid,
            state: selected.state,
            result: selected.result || undefined,
            url: selected.url,
          }),
        ]
      : [];
    const output: JsonObject = {
      pull_request: compact({
        id,
        state: prState ? prState.toLowerCase() : "unknown",
        url: prUrl || undefined,
      }),
      source: compact({
        repository: sourceRepo,
        branch: headBranch || undefined,
        commit: fullHead || rawHead || undefined,
      }),
      result: kind,
      reason,
      pipelines,
      ...(ambiguous > 0 ? { unidentified_pipelines: ambiguous } : {}),
      ...(help.length ? { help } : {}),
    };
    return { output, exitCode: exitCodeFor(reason, kind) };
  };

  const evaluate = (): Evaluation => {
    if (selected && selected.state !== "completed")
      return { reason: "pending", terminal: false };
    // An incomplete target could belong to any selector, so no verdict taken
    // from this scan is final.
    if (ambiguous > 0) return { reason: "identity-unresolved", terminal: false };
    if (selected?.conflict) return { reason: "conflicting", terminal: true };
    const result = selected?.result;
    if (result === "failed") return { reason: "failed", terminal: true };
    if (result === "error") return { reason: "error", terminal: true };
    if (result === "stopped") return { reason: "stopped", terminal: true };
    if (result === "expired") return { reason: "expired", terminal: true };
    if (!selected) return { reason: "no-matching-pipeline", terminal: false };
    if (!result) return { reason: "unconfirmed", terminal: false };
    if (result !== "successful") return { reason: "unknown", terminal: true };
    return { reason: "success", terminal: true };
  };

  // Applies one PR response: a changed head clears every run selected for the
  // previous head before anything reads the selection.
  const applyPr = (pr: JsonObject): string => {
    const state = text(pr, "state").toUpperCase();
    if (!PR_STATES.has(state)) {
      throw new AxiError("Bitbucket returned an incomplete pull request", "API_ERROR", [
        "The pull request state cannot be read, so the watch cannot tell whether it is still open",
      ]);
    }
    const raw = nestedText(pr, "source", "commit", "hash").toLowerCase();
    if (!raw) {
      throw new AxiError("pull request has no source commit", "API_ERROR", [
        "The pull request head cannot be watched until Bitbucket reports a commit",
      ]);
    }
    prUrl = nestedText(pr, "links", "html", "href") || prUrl;
    if (raw !== rawHead) {
      if (rawHead) progress(`head changed from ${rawHead} to ${raw}`);
      rawHead = raw;
      fullHead = "";
      selected = undefined;
      selectedSelector = options.selector ?? "";
      availableSelectors = [];
      ambiguous = 0;
      scanned = false;
      printedLabel = "";
      progress(
        `head ${raw}${nestedText(pr, "source", "branch", "name") ? ` on ${nestedText(pr, "source", "branch", "name")}` : ""}`,
      );
    }
    prState = state;
    sourceRepo = nestedText(pr, "source", "repository", "full_name") || ctx.nwo;
    headBranch = nestedText(pr, "source", "branch", "name") || headBranch;
    return state;
  };

  const selectionSignature = (): string =>
    selected
      ? `${selectedSelector}:${selected.build}:${selected.state}:${selected.result}:${selected.conflict ? "conflict" : ""}`
      : "";

  // Reads the PR again, relists this head's pipelines, then reads the PR a
  // final time. Callers use it to confirm a terminal scan before returning it.
  const rescan = async (): Promise<{
    state: string;
    changed: boolean;
    reselected: boolean;
    reason: WatchReason | undefined;
  }> => {
    const head = rawHead;
    const before = applyPr(object(await request(prPath)));
    if (rawHead !== head)
      return { state: before, changed: true, reselected: false, reason: undefined };
    const signature = selectionSignature();
    scanned = false;
    await listPipelines(request, ctx, id, fullHead);
    scanned = true;
    const after = applyPr(object(await request(prPath)));
    const evaluation = evaluate();
    return {
      state: after,
      changed: rawHead !== head || after !== before,
      reselected: selectionSignature() !== signature,
      reason: evaluation.terminal ? evaluation.reason : undefined,
    };
  };

  try {
    progress(`watching PR ${id} in ${ctx.nwo}`);
    for (;;) {
      if (options.signal?.aborted) throw new EndWatch("interrupted");
      // After the first round the deadline stops further polls, including one
      // reached by sleeping exactly to the deadline.
      if (polls > 0 && now() >= deadline) return finish(deadlineReason());
      polls++;
      // Every poll starts an unconfirmed observation, even before its PR read.
      scanned = false;

      const state = applyPr(object(await request(prPath)));

      if (state !== "OPEN") {
        progress(`pull request is ${state.toLowerCase()}`);
        if (!evaluate().terminal) return finish("pr-closed");
        const observed = await rescan();
        if (observed.state === "OPEN") {
          progress("pull request reopened; polling again");
          continue;
        }
        if (observed.reselected) {
          progress("pipelines changed while confirming the result; polling again");
          continue;
        }
        return finish(observed.reason ?? "pr-closed");
      }

      fullHead = await resolveHead(request, progress, resolvedHeads, sourceRepo, rawHead);
      await listPipelines(request, ctx, id, fullHead);
      scanned = true;

      const evaluation = evaluate();
      if (evaluation.terminal) {
        // A failure, stop or success is returned only after a fresh scan and a
        // final head read agree with the scan that produced it.
        const observed = await rescan();
        if (observed.changed) {
          progress("observations changed while confirming the result; polling again");
          continue;
        }
        if (observed.reselected) {
          progress("pipelines changed while confirming the result; polling again");
          continue;
        }
        if (observed.state !== "OPEN") progress(`pull request is ${observed.state.toLowerCase()}`);
        const confirmed = observed.reason ?? (observed.state === "OPEN" ? undefined : "pr-closed");
        if (!confirmed) {
          progress("pipelines changed while confirming the result; polling again");
          continue;
        }
        if (confirmed !== "pr-closed") progress(`result ${confirmed}`);
        return finish(confirmed);
      }

      if (now() >= deadline) return finish(deadlineReason());
      const remaining = deadline - now();
      await sleep(Math.max(0, Math.min(options.intervalSeconds * 1000, remaining)), options.signal);
      if (options.signal?.aborted) throw new EndWatch("interrupted");
    }
  } catch (error) {
    if (error instanceof EndWatch) return finish(error.reason);
    if (options.signal?.aborted) return finish("interrupted");
    if (now() >= deadline) return finish(deadlineReason());
    throw error;
  }

  async function listPipelines(
    doRequest: typeof request,
    repo: RepoContext,
    prId: number,
    sha: string,
  ): Promise<void> {
    // Each complete scan replaces the selection, so a rerun replaces the run it
    // supersedes and an omitted run cannot keep a stale verdict alive.
    const fresh = new Map<string, SelectedPipeline>();
    const conflicts = new Set<string>();
    let ambiguousCount = 0;
    let path = `${repoPath(repo)}/pipelines`;
    const listPath = path;
    let query: Record<string, string | number | undefined> | undefined = {
      pagelen: PAGE_SIZE,
      sort: "-created_on",
      "target.commit.hash": sha,
    };
    const followed = new Set<string>();
    for (;;) {
      const payload = object(await doRequest(path, query));
      const values = payload["values"];
      if (!Array.isArray(values)) {
        throw new AxiError("Bitbucket returned an incomplete pipeline page", "API_ERROR", [
          "The watch cannot confirm this commit's pipelines from a page without a value list",
        ]);
      }
      for (const value of values) {
        if (!isObject(value) || !isObject(value["target"])) throw incompleteEntry();
        const raw = value;
        const target = value["target"];
        const classification = classifyPipeline(target, sha, prId);
        if (classification === "unidentified") {
          ambiguousCount++;
          continue;
        }
        if (classification === "ignore") continue;
        const run = selectedPipeline(raw, target);
        const current = fresh.get(run.selector);
        if (!current) {
          fresh.set(run.selector, run);
          continue;
        }
        const merged = mergeRun(current, run);
        fresh.set(run.selector, merged);
        if (merged.conflict) conflicts.add(run.selector);
      }
      for (const selector of conflicts) {
        const run = fresh.get(selector);
        if (run) fresh.set(selector, { ...run, conflict: true });
      }
      const next = payload["next"];
      if (next === undefined || next === null) break;
      if (typeof next !== "string") {
        throw new AxiError("Bitbucket returned an invalid pagination link", "API_ERROR");
      }
      if (followed.has(next)) {
        throw new AxiError("Bitbucket returned a repeating pagination link", "API_ERROR", [
          "The watch stopped following pages that repeat the same link",
        ]);
      }
      followed.add(next);
      ({ path, query } = nextPage(next, listPath));
    }
    availableSelectors = [...fresh.keys()].sort();
    ambiguous = ambiguousCount;
    if (options.selector) {
      selectedSelector = options.selector;
      selected = fresh.get(options.selector);
    } else if (fresh.size > 1) {
      selected = undefined;
      throw new EndWatch("selector-required");
    } else {
      const entries = [...fresh.entries()];
      selectedSelector = entries[0]?.[0] ?? "";
      selected = entries[0]?.[1];
    }
    if (!selected) {
      printedLabel = "";
      return;
    }
    const label = `${selected.build} ${selected.state}${selected.result ? `/${selected.result}` : ""}`;
    if (label === printedLabel) return;
    printedLabel = label;
    progress(
      `watching build ${selected.build} (${selectedSelector}): ${selected.state}${selected.result ? `/${selected.result}` : ""}`,
    );
  }
}

// Resolves an abbreviated PR head in the source repository, which may be a
// fork, so commit comparison uses the full hash.
async function resolveHead(
  request: (path: string, query?: Record<string, string | number | undefined>) => Promise<Json>,
  progress: (line: string) => void,
  cache: Map<string, string>,
  sourceRepo: string,
  rawHead: string,
): Promise<string> {
  if (/^[0-9a-f]{40}$/.test(rawHead)) return rawHead;
  const cached = cache.get(rawHead);
  if (cached) return cached;
  const payload = object(
    await request(`${repoApiPath(sourceRepo)}/commit/${encodeURIComponent(rawHead)}`),
  );
  const full = text(payload, "hash").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(full)) {
    throw new AxiError(`could not resolve commit ${rawHead}`, "API_ERROR", [
      `Bitbucket did not return a full commit hash for ${sourceRepo}`,
    ]);
  }
  cache.set(rawHead, full);
  if (full !== rawHead && !full.startsWith(rawHead)) {
    throw new AxiError(`resolved commit ${full} does not match ${rawHead}`, "API_ERROR", [
      `Bitbucket returned a commit hash outside ${sourceRepo}`,
    ]);
  }
  if (full !== rawHead) progress(`resolved ${rawHead} to ${full} in ${sourceRepo}`);
  return full;
}

// Only native pull request pipeline targets for this exact commit and PR can
// produce a verdict. A PR target that lost its commit hash or PR id is
// plausible but unattributable: it is counted and can never yield a pass.
function classifyPipeline(
  target: JsonObject,
  sha: string,
  prId: number,
): "match" | "unidentified" | "ignore" {
  const type = text(target, "type");
  if (!type) throw incompleteEntry();
  if (type !== "pipeline_pullrequest_target") return "ignore";
  const hash = nestedText(target, "commit", "hash").toLowerCase();
  if (hash && hash !== sha) return "ignore";
  const prRef = isObject(target["pullrequest"]) ? target["pullrequest"] : undefined;
  const targetPr = prRef ? number(prRef, "id") : undefined;
  if (targetPr !== undefined && targetPr !== prId) return "ignore";
  if (!hash || targetPr === undefined) return "unidentified";
  return "match";
}

function selectedPipeline(raw: JsonObject, target: JsonObject): SelectedPipeline {
  const createdOn = text(raw, "created_on");
  const build = number(raw, "build_number");
  if (!createdOn || Number.isNaN(Date.parse(createdOn)) || build === undefined)
    throw incompleteEntry();
  return {
    selector: selectorOf(target),
    build,
    uuid: text(raw, "uuid"),
    state: (nestedText(raw, "state", "name") || "unknown").toLowerCase(),
    result: nestedText(raw, "state", "result", "name").toLowerCase(),
    url: nestedText(raw, "links", "html", "href") || undefined,
    createdOn,
  };
}

function selectorOf(target: JsonObject): string {
  const selector = target["selector"];
  if (selector === undefined || selector === null) return "default";
  if (!isObject(selector)) throw incompleteEntry();
  const type = text(selector, "type");
  const pattern = text(selector, "pattern") || text(selector, "name");
  if (!type || !pattern) throw incompleteEntry();
  return `${type}:${pattern}`;
}

function incompleteEntry(): AxiError {
  return new AxiError("Bitbucket returned an incomplete pipeline entry", "API_ERROR", [
    "The watch cannot confirm this commit's pipelines from an entry missing a target, selector or ordering field",
  ]);
}

function isNewer(candidate: SelectedPipeline, current: SelectedPipeline): boolean {
  const candidateTime = Date.parse(candidate.createdOn);
  const currentTime = Date.parse(current.createdOn);
  if (candidateTime !== currentTime) return candidateTime > currentTime;
  return candidate.build > current.build;
}

// created_on is the run's creation time, not the time of the observed state, so
// terminal snapshots of one build that disagree stay inconclusive.
function mergeRun(current: SelectedPipeline, run: SelectedPipeline): SelectedPipeline {
  const sameRun = current.build === run.build || (!!current.uuid && current.uuid === run.uuid);
  if (!sameRun) return isNewer(run, current) ? run : current;
  if (current.state === "completed" && run.state !== "completed") return current;
  if (run.state !== "completed") return run;
  if (current.state !== "completed") return run;
  if (!run.result) return current;
  if (!current.result) return run;
  if (current.conflict || run.conflict || run.result !== current.result)
    return { ...current, conflict: true };
  return run;
}

// Follows a pagination link only when it stays on this pipeline list.
function nextPage(next: string, listPath: string): { path: string; query: Record<string, string> } {
  let url: URL;
  try {
    url = new URL(next);
  } catch {
    throw new AxiError("Bitbucket returned an invalid pagination link", "API_ERROR");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "api.bitbucket.org" ||
    url.pathname !== `/2.0/${listPath}`
  ) {
    throw new AxiError("Bitbucket returned a pagination link outside this pipeline list", "API_ERROR", [
      "The watch only follows its own api.bitbucket.org pipeline pages",
    ]);
  }
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) query[key] = value;
  return { path: listPath, query };
}

function repoApiPath(fullName: string): string {
  const parts = fullName.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AxiError(`invalid source repository: ${fullName || "unknown"}`, "API_ERROR", [
      "The pull request source repository must be `<workspace>/<repo>`",
    ]);
  }
  return `repositories/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function kindFor(reason: WatchReason): ResultKind {
  if (reason === "success") return "pass";
  if (
    reason === "failed" ||
    reason === "error" ||
    reason === "stopped" ||
    reason === "expired" ||
    reason === "unknown"
  )
    return "fail";
  if (
    reason === "identity-unresolved" ||
    reason === "unconfirmed" ||
    reason === "conflicting" ||
    reason === "selector-required" ||
    reason === "pr-closed"
  )
    return "inconclusive";
  return "pending";
}

function exitCodeFor(reason: WatchReason, kind: ResultKind): number {
  if (reason === "interrupted") return 130;
  if (reason === "rate-limited") return 8;
  if (kind === "pass") return 0;
  if (kind === "fail") return 1;
  if (kind === "pending") return 8;
  return 3;
}

function helpFor(reason: WatchReason, ctx: RepoContext, selectors: string[]): string[] {
  const hint = repoHint(ctx);
  if (reason === "selector-required")
    return [
      `Several pipeline selectors qualify: ${selectors.join(", ")}`,
      `Rerun with \`bitbucket-axi pr watch <id> --selector <name>${hint}\` to watch one`,
    ];
  if (
    reason === "failed" ||
    reason === "error" ||
    reason === "stopped" ||
    reason === "expired" ||
    reason === "unknown"
  )
    return [`Run \`bitbucket-axi pipeline view <uuid>${hint}\` for the selected run`];
  if (reason === "pending")
    return [
      "At least one selected pipeline was still active at the deadline",
      "Rerun with a larger --timeout to keep watching",
    ];
  if (reason === "no-matching-pipeline")
    return [
      "Bitbucket reported no native pull request pipeline for this commit before the deadline",
      `Run \`bitbucket-axi pipeline list${hint}\` to inspect all runs`,
    ];
  if (reason === "identity-unresolved")
    return [
      "A pull request pipeline on this commit did not report a pull request id, so it cannot be confirmed or excluded",
      "Inspect that run in Bitbucket before treating CI as passed",
    ];
  if (reason === "pr-closed")
    return ["The pull request left open state before a terminal pipeline result was confirmed"];
  if (reason === "conflicting")
    return [
      "Bitbucket returned conflicting results for the same build, so no single result can be confirmed",
      "Inspect that run in Bitbucket before treating CI as passed",
    ];
  if (reason === "unconfirmed")
    return [
      "The deadline arrived before this head's pipelines were fully listed or its result rechecked",
      "Rerun with a larger --timeout to keep watching",
    ];
  if (reason === "rate-limited")
    return [
      "Bitbucket rate limiting prevented a result before the watch deadline",
      "Retry after the limit clears",
    ];
  if (reason === "interrupted")
    return ["The watch was interrupted before a verdict was confirmed"];
  return [];
}
