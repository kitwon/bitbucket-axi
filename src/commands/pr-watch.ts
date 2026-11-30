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
const ACTIVE_STATES = new Set(["pending", "in_progress", "paused", "halted"]);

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
  // Identity keys this head's records were seen with under a foreign target.
  const foreign = new Set<string>();
  let availableSelectors: string[] = [];
  const resolvedHeads = new Map<string, string>();
  let printedLabel = "";
  let rawHead = "";
  let fullHead = "";
  let sourceRepo = ctx.nwo;
  let headBranch = "";
  let prState = "";
  let prUrl = "";
  // A plausible PR pipeline on this commit that omitted its commit hash, PR id
  // or selector cannot be confirmed or excluded, so it must never yield a pass.
  let ambiguous = 0;
  let incomplete = false;
  let coverageGap = false;
  let selectionLost = false;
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
    if (selected?.conflict) return "conflicting";
    if (ambiguous > 0) return "identity-unresolved";
    if (incomplete || coverageGap || selectionLost) return "unconfirmed";
    if (selected && selected.state !== "completed")
      return isActiveState(selected.state) ? "pending" : "unconfirmed";
    if (!scanned) return "unconfirmed";
    return selected ? "unconfirmed" : "no-matching-pipeline";
  };

  // Paces a retry inside the one deadline instead of looping on requests.
  const pause = async (): Promise<void> => {
    const remaining = deadline - now();
    if (remaining <= 0) throw new EndWatch(deadlineReason());
    await sleep(Math.max(0, Math.min(options.intervalSeconds * 1000, remaining)), options.signal);
    if (options.signal?.aborted) throw new EndWatch("interrupted");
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
    if (selected?.conflict) return { reason: "conflicting", terminal: true };
    // An incomplete target could belong to any selector, so no verdict taken
    // from this scan is final.
    if (ambiguous > 0) return { reason: "identity-unresolved", terminal: false };
    if (incomplete || coverageGap || selectionLost)
      return { reason: "unconfirmed", terminal: false };
    if (selected && selected.state !== "completed")
      return {
        reason: isActiveState(selected.state) ? "pending" : "unconfirmed",
        terminal: false,
      };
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
    const repo = nestedText(pr, "source", "repository", "full_name");
    if (!PR_STATES.has(state) || !repo) {
      throw new AxiError("Bitbucket returned an incomplete pull request", "API_ERROR", [
        "The pull request state or source repository cannot be read, so the watch cannot prove which commit it is watching",
      ]);
    }
    const raw = nestedText(pr, "source", "commit", "hash").toLowerCase();
    if (!raw) {
      throw new AxiError("pull request has no source commit", "API_ERROR", [
        "The pull request head cannot be watched until Bitbucket reports a commit",
      ]);
    }
    prUrl = nestedText(pr, "links", "html", "href") || prUrl;
    if (raw !== rawHead || repo !== sourceRepo) {
      if (rawHead) progress(`head changed from ${rawHead} to ${raw} in ${repo}`);
      rawHead = raw;
      sourceRepo = repo;
      fullHead = "";
      selected = undefined;
      selectedSelector = options.selector ?? "";
      availableSelectors = [];
      ambiguous = 0;
      incomplete = false;
      coverageGap = false;
      selectionLost = false;
      foreign.clear();
      scanned = false;
      printedLabel = "";
      progress(
        `head ${raw}${nestedText(pr, "source", "branch", "name") ? ` on ${nestedText(pr, "source", "branch", "name")}` : ""}`,
      );
    }
    prState = state;
    headBranch = nestedText(pr, "source", "branch", "name") || headBranch;
    return state;
  };

  const selectionSignature = (): string =>
    selected
      ? `${selectedSelector}:${selected.build}:${selected.uuid}:${selected.createdOn}:${selected.state}:${selected.result}:${selected.conflict ? "conflict" : ""}`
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
    if (!fullHead)
      fullHead = await resolveHead(request, progress, resolvedHeads, sourceRepo, rawHead);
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
        const closedScan = await rescan();
        if (closedScan.state === "OPEN") {
          progress("pull request reopened; polling again");
          await pause();
          continue;
        }
        if (closedScan.reselected) {
          progress("pipelines changed while confirming the result; polling again");
          await pause();
          continue;
        }
        return finish(closedScan.reason ?? "pr-closed");
      }

      fullHead = await resolveHead(request, progress, resolvedHeads, sourceRepo, rawHead);
      await listPipelines(request, ctx, id, fullHead);
      scanned = true;

      const evaluation = evaluate();
      if (evaluation.terminal) {
        // A failure, stop or success is returned only after a fresh scan and a
        // final head read agree with the scan that produced it.
        const confirmedScan = await rescan();
        if (confirmedScan.changed) {
          progress("observations changed while confirming the result; polling again");
          await pause();
          continue;
        }
        if (confirmedScan.reselected) {
          progress("pipelines changed while confirming the result; polling again");
          await pause();
          continue;
        }
        if (confirmedScan.state !== "OPEN")
          progress(`pull request is ${confirmedScan.state.toLowerCase()}`);
        const confirmed =
          confirmedScan.reason ?? (confirmedScan.state === "OPEN" ? undefined : "pr-closed");
        if (!confirmed) {
          progress("pipelines changed while confirming the result; polling again");
          await pause();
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
    const runs: SelectedPipeline[] = [];
    let ambiguousCount = 0;
    let observedUnresolved = false;
    let gap = false;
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
        gap = true;
        break;
      }
      for (const value of values) {
        if (!isObject(value) || !isObject(value["target"])) {
          observedUnresolved = true;
          continue;
        }
        const target = value["target"];
        const buildValue = value["build_number"];
        if (buildValue !== undefined && !isPositiveInteger(buildValue)) {
          observedUnresolved = true;
          continue;
        }
        const classification = classifyPipeline(target, sha, prId);
        if (classification === "incomplete") {
          observedUnresolved = true;
          continue;
        }
        if (classification === "unidentified") {
          ambiguousCount++;
          continue;
        }
        if (classification === "ignore") {
          const build = number(value, "build_number");
          const uuid = text(value, "uuid");
          if (build !== undefined) foreign.add(`b${build}`);
          if (uuid) foreign.add(`u${uuid}`);
          continue;
        }
        const run = selectedPipeline(value, target);
        if (!run) {
          observedUnresolved = true;
          continue;
        }
        runs.push(run);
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
    // Evidence seen on an earlier scan of this head stays unresolved: a later
    // scan that no longer lists it cannot prove what it was. A page that could
    // not be read only holds the verdict until a later scan reads every page.
    ambiguous = Math.max(ambiguous, ambiguousCount);
    if (observedUnresolved) incomplete = true;
    coverageGap = gap;

    const conflictBuilds = new Set<number>();
    const byBuild = new Map<number, SelectedPipeline>();
    const uuidOwner = new Map<string, number>();
    for (const run of runs) {
      const seen = byBuild.get(run.build);
      if (seen) {
        // One build cannot belong to two selectors, so the choice of selector
        // stays unproven even when a newer run supersedes this build.
        if (seen.selector !== run.selector) incomplete = true;
        if (seen.createdOn !== run.createdOn) incomplete = true;
        if (contradicts(seen, run, true)) conflictBuilds.add(run.build);
        byBuild.set(run.build, preferSnapshot(seen, run));
      } else {
        byBuild.set(run.build, run);
      }
      if (!run.uuid) continue;
      const owner = uuidOwner.get(run.uuid);
      if (owner !== undefined && owner !== run.build) {
        conflictBuilds.add(owner);
        conflictBuilds.add(run.build);
      } else {
        uuidOwner.set(run.uuid, run.build);
      }
    }
    const fresh = new Map<string, SelectedPipeline>();
    for (const run of byBuild.values()) {
      const current = fresh.get(run.selector);
      if (!current || isNewer(run, current)) fresh.set(run.selector, run);
    }
    availableSelectors = [...fresh.keys()].sort();
    if (!options.selector && fresh.size > 1) {
      selected = undefined;
      throw new EndWatch("selector-required");
    }
    if (!selectedSelector) {
      // An automatically chosen selector has to come from a complete scan, or a
      // later selector could be missed without ever asking the caller. Runs read
      // before the unreadable page stay evidence this head cannot pass on.
      if (gap || fresh.size === 0) {
        if (gap && fresh.size > 0) incomplete = true;
        selected = undefined;
        printedLabel = "";
        return;
      }
      selectedSelector = fresh.keys().next().value ?? "";
    }
    const candidate = fresh.get(selectedSelector);
    const before = selected;
    // A selected run that one scan does not list may reappear untouched, so a
    // lost candidate is only unresolved until a scan proves it gone.
    selectionLost = false;
    if (!candidate) {
      selectionLost = !!before;
    } else if (!before || sameRun(before, candidate) || isNewer(candidate, before)) {
      selected = candidate;
    } else {
      selectionLost = true;
    }
    if (!selected) {
      printedLabel = "";
      return;
    }
    for (const run of byBuild.values()) {
      if (foreign.has(`b${run.build}`) || (!!run.uuid && foreign.has(`u${run.uuid}`)))
        conflictBuilds.add(run.build);
    }
    // A confirmation that no longer states the result cannot inherit the one it
    // is supposed to confirm.
    if (
      candidate &&
      before &&
      candidate.build === before.build &&
      before.result &&
      !candidate.result
    )
      conflictBuilds.add(candidate.build);
    if (conflictBuilds.has(selected.build)) selected = { ...selected, conflict: true };
    if (before && sameRun(before, selected)) {
      if (before.createdOn !== selected.createdOn) incomplete = true;
      selected = mergeRun(before, selected);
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
  const key = `${sourceRepo}:${rawHead}`;
  const cached = cache.get(key);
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
  cache.set(`${sourceRepo}:${rawHead}`, full);
  if (full !== rawHead && !full.startsWith(rawHead)) {
    throw new AxiError(`resolved commit ${full} does not match ${rawHead}`, "API_ERROR", [
      `Bitbucket returned a commit hash outside ${sourceRepo}`,
    ]);
  }
  if (full !== rawHead) progress(`resolved ${rawHead} to ${full} in ${sourceRepo}`);
  return full;
}

// Only native pull request pipeline targets for this exact commit and PR can
// produce a verdict. A PR target that lost its commit hash, PR id or selector is
// plausible but unattributable: it is counted and can never yield a pass.
function classifyPipeline(
  target: JsonObject,
  sha: string,
  prId: number,
): "match" | "unidentified" | "ignore" | "incomplete" {
  const type = text(target, "type");
  if (!type) return "incomplete";
  if (type !== "pipeline_pullrequest_target") return "ignore";
  const hash = nestedText(target, "commit", "hash");
  if (hash && !/^[0-9a-f]{7,40}$/.test(hash)) return "incomplete";
  const prRef = isObject(target["pullrequest"]) ? target["pullrequest"] : undefined;
  const targetPr = prRef ? prRef["id"] : undefined;
  if (targetPr !== undefined && !isPositiveInteger(targetPr)) return "incomplete";
  // An abbreviated hash that prefixes the watched commit may be that commit.
  if (hash && hash !== sha && !sha.startsWith(hash)) return "ignore";
  if (targetPr !== undefined && targetPr !== prId) return "ignore";
  if (hash !== sha || targetPr !== prId) return "unidentified";
  return "match";
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function selectedPipeline(raw: JsonObject, target: JsonObject): SelectedPipeline | undefined {
  const createdOn = text(raw, "created_on");
  const build = number(raw, "build_number");
  const selector = selectorOf(target);
  if (!selector || !createdOn || Number.isNaN(Date.parse(createdOn)) || build === undefined)
    return undefined;
  return {
    selector,
    build,
    uuid: text(raw, "uuid"),
    state: (nestedText(raw, "state", "name") || "unknown").toLowerCase(),
    result: nestedText(raw, "state", "result", "name").toLowerCase(),
    url: nestedText(raw, "links", "html", "href") || undefined,
    createdOn,
  };
}

// Each native selector keeps its own pattern; a run without a readable selector
// is missing evidence and cannot be matched through another field.
function selectorOf(target: JsonObject): string | undefined {
  const selector = target["selector"];
  if (!isObject(selector)) return undefined;
  const type = text(selector, "type");
  if (!type) return undefined;
  if (type === "default") return "default";
  const pattern = text(selector, "pattern");
  if (!pattern) return undefined;
  if (type === "pull-requests") return `pull-requests:${pattern}`;
  if (type === "branches") return `branch:${pattern}`;
  if (type === "custom") return `custom:${pattern}`;
  return undefined;
}

function isActiveState(state: string): boolean {
  return ACTIVE_STATES.has(state);
}

function sameRun(a: SelectedPipeline, b: SelectedPipeline): boolean {
  return a.build === b.build || (!!a.uuid && a.uuid === b.uuid);
}

function isNewer(candidate: SelectedPipeline, current: SelectedPipeline): boolean {
  const candidateTime = Date.parse(candidate.createdOn);
  const currentTime = Date.parse(current.createdOn);
  if (candidateTime !== currentTime) return candidateTime > currentTime;
  return candidate.build > current.build;
}

// Two snapshots of one run that disagree cannot prove one verdict. A run may
// only move forward across scans, so active-to-completed is progress while a
// completed-to-active reversal is contradictory at any distance.
function contradicts(a: SelectedPipeline, b: SelectedPipeline, sameScan = false): boolean {
  if (a.build !== b.build) return true;
  if (!!a.uuid && !!b.uuid && a.uuid !== b.uuid) return true;
  if (a.selector !== b.selector) return true;
  if (a.createdOn !== b.createdOn) return true;
  if (sameScan && (a.state === "completed") !== (b.state === "completed")) return true;
  if (a.state === "completed" && b.state !== "completed") return true;
  return !!a.result && !!b.result && a.result !== b.result;
}

function preferSnapshot(current: SelectedPipeline, run: SelectedPipeline): SelectedPipeline {
  let preferred: SelectedPipeline;
  if (run.state === "completed" && run.result) preferred = run;
  else if (current.state === "completed" && current.result) preferred = current;
  else if (run.state === "completed") preferred = run;
  else if (current.state === "completed") preferred = current;
  else preferred = run;
  if (preferred.uuid) return preferred;
  const learned = current.uuid || run.uuid;
  return learned ? { ...preferred, uuid: learned } : preferred;
}

// created_on is the run's creation time, not the time of the observed state, so
// terminal snapshots of one build that disagree stay inconclusive.
function mergeRun(current: SelectedPipeline, run: SelectedPipeline): SelectedPipeline {
  const merged = preferSnapshot(current, run);
  if (current.conflict || run.conflict || contradicts(current, run))
    return { ...merged, conflict: true };
  return merged;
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
