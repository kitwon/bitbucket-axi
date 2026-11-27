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
  aliases: string[];
}

// Stops the polling loop without losing the state gathered so far.
class EndWatch extends Error {
  constructor(readonly reason: WatchReason) {
    super(reason);
  }
}

// Watches the source commit of one pull request and reports the native
// Bitbucket Pipelines attached to that exact pull request and commit. The
// selected pipeline per selector is always the newest run, so a rerun replaces
// the run it supersedes.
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

  const selected = new Map<string, SelectedPipeline>();
  const resolvedHeads = new Map<string, string>();
  const printedStates = new Map<string, string>();
  let rawHead = "";
  let fullHead = "";
  let sourceRepo = ctx.nwo;
  let headBranch = "";
  let prState = "";
  let prUrl = "";
  const unidentified = new Map<string, Set<string>>();
  const excluded = new Set<string>();
  // Identities verified against this head, kept as connected groups so an alias
  // learned later still excludes the whole run. Identity only: a retained
  // identity never makes a run selectable by itself.
  const knownGroups = new Map<string, Set<string>>();
  // A selector whose selected run was excluded loses its candidate until a
  // fresh scan lists a qualifying run for it again; until then no verdict.
  const exclusionGaps = new Set<string>();
  let unkeyedUnidentified = false;
  let scanned = false;
  let polls = 0;

  const rememberUnidentified = (keys: string[]): void => {
    const group = new Set(keys);
    for (const key of keys) {
      const existing = unidentified.get(key);
      if (existing) for (const alias of existing) group.add(alias);
    }
    for (const alias of group) unidentified.set(alias, group);
  };

  const takeUnidentified = (keys: string[]): string[] => {
    const groups = new Set<Set<string>>();
    for (const key of keys) {
      const group = unidentified.get(key);
      if (group) groups.add(group);
    }
    const aliases: string[] = [];
    for (const group of groups) {
      for (const alias of group) {
        unidentified.delete(alias);
        aliases.push(alias);
      }
    }
    return aliases;
  };

  const knownGroup = (keys: string[]): string[] => {
    const group = new Set<string>();
    for (const key of keys) {
      const existing = knownGroups.get(key);
      if (existing) for (const alias of existing) group.add(alias);
    }
    return [...group];
  };

  const linkKnown = (keys: string[]): void => {
    const group = new Set([...keys, ...knownGroup(keys)]);
    for (const alias of group) knownGroups.set(alias, group);
  };

  const unidentifiedRuns = (): number => new Set(unidentified.values()).size;

  // Only a conclusive response for the same run, or a new head, can resolve an
  // unidentified target; a run without a reliable key never can.
  const unresolvedIdentity = (): boolean => unidentifiedRuns() > 0 || unkeyedUnidentified;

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
    const runs = [...selected.values()];
    if (runs.some((run) => run.state !== "completed")) return "pending";
    if (unresolvedIdentity()) return "identity-unresolved";
    if (!scanned) return "unconfirmed";
    if (exclusionGaps.size > 0) return "unconfirmed";
    return runs.length === 0 ? "no-matching-pipeline" : "unconfirmed";
  };

  const finish = (reason: WatchReason): WatchOutcome => {
    const kind = kindFor(reason);
    const help = helpFor(reason, ctx);
    const unidentifiedCount = unidentifiedRuns() + (unkeyedUnidentified ? 1 : 0);
    const pipelines = [...selected.values()]
      .sort((a, b) => a.selector.localeCompare(b.selector))
      .map((run) => compact({
        selector: run.selector,
        build: run.build,
        uuid: run.uuid,
        state: run.state,
        result: run.result || undefined,
        url: run.url,
      }));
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
      ...(unidentifiedCount > 0 ? { unidentified_pipelines: unidentifiedCount } : {}),
      ...(help.length ? { help } : {}),
    };
    return { output, exitCode: exitCodeFor(reason, kind) };
  };

  const evaluate = (): Evaluation => {
    const runs = [...selected.values()];
    if (runs.some((run) => run.state !== "completed"))
      return { reason: "pending", terminal: false };
    // An unresolved target could belong to any selector, so no verdict taken
    // from the current selection is final.
    if (unresolvedIdentity()) return { reason: "identity-unresolved", terminal: false };
    if (exclusionGaps.size > 0) return { reason: "unconfirmed", terminal: false };
    if (runs.some((run) => run.conflict)) return { reason: "conflicting", terminal: true };
    const results = runs.map((run) => run.result);
    if (results.includes("failed")) return { reason: "failed", terminal: true };
    if (results.includes("error")) return { reason: "error", terminal: true };
    if (results.includes("stopped")) return { reason: "stopped", terminal: true };
    if (results.includes("expired")) return { reason: "expired", terminal: true };
    if (results.some((result) => result !== "successful"))
      return { reason: "unknown", terminal: true };
    if (runs.length === 0) return { reason: "no-matching-pipeline", terminal: false };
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
      selected.clear();
      unidentified.clear();
      excluded.clear();
      knownGroups.clear();
      exclusionGaps.clear();
      unkeyedUnidentified = false;
      scanned = false;
      printedStates.clear();
      progress(`head ${raw}${nestedText(pr, "source", "branch", "name") ? ` on ${nestedText(pr, "source", "branch", "name")}` : ""}`);
    }
    prState = state;
    sourceRepo = nestedText(pr, "source", "repository", "full_name") || ctx.nwo;
    headBranch = nestedText(pr, "source", "branch", "name") || headBranch;
    return state;
  };

  const selectionSignature = (): string =>
    [...selected.entries()]
      .map(([selector, run]) => `${selector}:${run.build}:${run.state}:${run.result}`)
      .sort()
      .join("|");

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
    // The API list is authoritative only for runs it still returns. Keep the
    // newest run seen per selector for this head, so a transient omission or a
    // stale page cannot hide a failing run and turn a pass into a false one.
    const gapsBeforeScan = new Set(exclusionGaps);
    const scanCandidates = new Map<string, SelectedPipeline>();
    const matchesKeys = (run: SelectedPipeline, keys: string[]): boolean =>
      keys.some((key) => identityKeysOf(run).includes(key));
    // A partial entry that repeats an identity already selected for this head,
    // or listed earlier on this page, is the same run, not a new
    // unattributable target.
    const knownRun = (
      keys: string[],
      page: Map<string, SelectedPipeline>,
    ): SelectedPipeline | undefined => {
      for (const run of [...selected.values(), ...scanCandidates.values(), ...page.values()])
        if (matchesKeys(run, keys)) return run;
      return undefined;
    };
    const excludeRun = (keys: string[], page: Map<string, SelectedPipeline>): void => {
      const identity = [...new Set([...keys, ...knownGroup(keys), ...takeUnidentified(keys)])];
      for (const key of identity) excluded.add(key);
      for (const [selector, candidate] of scanCandidates) {
        if (matchesKeys(candidate, identity)) scanCandidates.delete(selector);
      }
      for (const map of [selected, page]) {
        for (const [selector, current] of map) {
          if (!matchesKeys(current, identity)) continue;
          const known = identityKeysOf(current);
          for (const key of known) excluded.add(key);
          map.delete(selector);
          printedStates.delete(selector);
          exclusionGaps.add(selector);
        }
      }
    };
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
      const pageBest = new Map<string, SelectedPipeline>();
      for (const value of values) {
        if (!isObject(value) || !isObject(value["target"])) throw incompleteEntry();
        const raw = value;
        const target = value["target"];
        const keys = identityKeys(raw);
        const known = knownRun(keys, pageBest);
        const classification = classifyPipeline(target, sha, prId);
        const identity = [
          ...new Set([...keys, ...(known ? identityKeysOf(known) : []), ...knownGroup(keys)]),
        ];
        if (identity.some((key) => excluded.has(key))) {
          excludeRun(identity, pageBest);
          continue;
        }
        if (classification === "ignore") {
          excludeRun(identity, pageBest);
          continue;
        }
        if (classification === "unidentified" && !known) {
          if (keys.length === 0) unkeyedUnidentified = true;
          else if (knownGroup(keys).length > 0) linkKnown([...keys, ...takeUnidentified(keys)]);
          else rememberUnidentified(keys);
          continue;
        }
        const resolved = takeUnidentified(identity);
        const run = {
          ...selectedPipeline(raw, target, known),
          aliases: [...new Set([...identity, ...resolved])],
        };
        linkKnown(identityKeysOf(run));
        pageBest.set(run.selector, mergeRun(pageBest.get(run.selector), run));
      }
      for (const [selector, run] of pageBest) {
        if (identityKeysOf(run).some((key) => excluded.has(key))) continue;
        selected.set(selector, mergeRun(selected.get(selector), run));
        scanCandidates.set(selector, mergeRun(scanCandidates.get(selector), run));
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
    for (const selector of gapsBeforeScan) {
      const survivor = scanCandidates.get(selector);
      if (survivor && !identityKeysOf(survivor).some((key) => excluded.has(key)))
        exclusionGaps.delete(selector);
    }
    for (const [selector, run] of selected) {
      const label = `${run.build} ${run.state}${run.result ? `/${run.result}` : ""}`;
      if (printedStates.get(selector) === label) continue;
      printedStates.set(selector, label);
      progress(`build ${run.build} (${selector}): ${run.state}${run.result ? `/${run.result}` : ""}`);
    }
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
  const payload = object(await request(`${repoApiPath(sourceRepo)}/commit/${encodeURIComponent(rawHead)}`));
  const full = text(payload, "hash").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(full)) {
    throw new AxiError(`could not resolve commit ${rawHead}`, "API_ERROR", [
      `Bitbucket did not return a full commit hash for ${sourceRepo}`,
    ]);
  }
  cache.set(rawHead, full);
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

// A snapshot of a known run may omit fields the run already reported; the
// known observation supplies them so a partial duplicate keeps that run's
// selector, ordering and state.
function selectedPipeline(
  raw: JsonObject,
  target: JsonObject,
  known?: SelectedPipeline,
): SelectedPipeline {
  const observedOn = text(raw, "created_on");
  const createdOn =
    observedOn && !Number.isNaN(Date.parse(observedOn)) ? observedOn : known?.createdOn;
  const build = number(raw, "build_number") ?? known?.build;
  if (build === undefined || !createdOn || Number.isNaN(Date.parse(createdOn)))
    throw incompleteEntry();
  const observedState = (nestedText(raw, "state", "name") || "").toLowerCase();
  return {
    selector: selectorOf(target, known),
    build,
    uuid: text(raw, "uuid") || known?.uuid || "",
    state:
      observedState && observedState !== "unknown" ? observedState : (known?.state ?? "unknown"),
    result: nestedText(raw, "state", "result", "name").toLowerCase() || known?.result || "",
    url: nestedText(raw, "links", "html", "href") || known?.url,
    createdOn,
    aliases: [],
  };
}

function identityKeys(raw: JsonObject): string[] {
  return runKeys(text(raw, "uuid"), number(raw, "build_number"));
}

function identityKeysOf(run: SelectedPipeline): string[] {
  return [...new Set([...runKeys(run.uuid, run.build), ...run.aliases])];
}

function runKeys(uuid: string, build: number | undefined): string[] {
  const keys: string[] = [];
  if (uuid) keys.push(uuid);
  if (build !== undefined) keys.push(`build-${build}`);
  return keys;
}

function selectorOf(target: JsonObject, known?: SelectedPipeline): string {
  const selector = target["selector"];
  if (selector === undefined || selector === null) return known?.selector ?? "default";
  if (!isObject(selector)) throw incompleteEntry();
  const type = text(selector, "type");
  const pattern = text(selector, "pattern") || text(selector, "name");
  if (!type || !pattern) {
    if (known) return known.selector;
    throw incompleteEntry();
  }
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

// Reconciles two observations of the same selector's run. created_on is the
// run's creation time, not the time of the observed state, so terminal
// snapshots of one build that disagree stay inconclusive.
function mergeRun(current: SelectedPipeline | undefined, run: SelectedPipeline): SelectedPipeline {
  if (!current) return run;
  const sameRun = (!!current.uuid && current.uuid === run.uuid) || current.build === run.build;
  if (!sameRun) return isNewer(run, current) ? run : current;
  const merged = ((): SelectedPipeline => {
    if (current.state === "completed" && run.state !== "completed") return current;
    if (run.state !== "completed") return run;
    if (current.state !== "completed") return run;
    if (!run.result) return current;
    if (!current.result) return run;
    if (run.conflict || current.conflict || run.result !== current.result) {
      return { ...current, conflict: true };
    }
    return run;
  })();
  // Keep every identity either observation knew, including one the winning
  // state snapshot dropped, so a later exclusion by any alias still matches.
  return {
    ...merged,
    uuid: merged.uuid || current.uuid || run.uuid,
    aliases: [
      ...new Set([
        ...current.aliases,
        ...run.aliases,
        ...runKeys(current.uuid, current.build),
        ...runKeys(run.uuid, run.build),
      ]),
    ],
  };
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

function helpFor(reason: WatchReason, ctx: RepoContext): string[] {
  const hint = repoHint(ctx);
  if (
    reason === "failed" ||
    reason === "error" ||
    reason === "stopped" ||
    reason === "expired" ||
    reason === "unknown"
  )
    return [`Run \`bitbucket-axi pipeline view <uuid>${hint}\` for the selected run`];
  if (reason === "pending")
    return ["At least one selected pipeline was still active at the deadline", "Rerun with a larger --timeout to keep watching"];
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
    return ["Bitbucket rate limiting prevented a result before the watch deadline", "Retry after the limit clears"];
  if (reason === "interrupted")
    return ["The watch was interrupted before a verdict was confirmed"];
  return [];
}
