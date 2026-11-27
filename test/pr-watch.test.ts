import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prCommand } from "../src/commands/index.js";
import { watchPullRequest, type WatchOptions, type WatchOutcome } from "../src/commands/pr-watch.js";
import type { RepoContext } from "../src/context.js";

vi.mock("../src/credentials.js", () => ({
  loadCredentials: vi.fn(() => ({ email: "agent@example.com", token: "test-token" })),
  saveCredentials: vi.fn(),
  clearCredentials: vi.fn(),
  loadGitCredentials: vi.fn(() => undefined),
  saveGitCredentials: vi.fn(),
  clearGitCredentials: vi.fn(),
}));

const fetchMock = vi.fn<typeof fetch>();
const ctx: RepoContext = { workspace: "acme", repo: "widgets", nwo: "acme/widgets", source: "flag" };
const PR_URL = "https://bitbucket.org/acme/widgets/pull-requests/42";
const RAW = "acdef1234567";
const FULL = `${RAW}${"0".repeat(28)}`;
const RAW_B = "bcdef1234567";
const FULL_B = `${RAW_B}${"0".repeat(28)}`;

function response(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function prPayload(
  options: { state?: string; hash?: string; repo?: string; branch?: string } = {},
) {
  return {
    id: 42,
    state: options.state ?? "OPEN",
    source: {
      repository: { full_name: options.repo ?? "acme/widgets" },
      branch: { name: options.branch ?? "feat/watch" },
      commit: { hash: options.hash ?? RAW },
    },
    links: { html: { href: PR_URL } },
  };
}

interface PipelineOptions {
  prId?: number | null;
  hash?: string;
  type?: string;
  selector?: { type: string; pattern?: string; name?: string };
  state?: string;
  result?: string;
  createdOn?: string;
}

function pipeline(build: number, options: PipelineOptions = {}) {
  const state = options.state ?? "COMPLETED";
  const result = options.result ?? "SUCCESSFUL";
  return {
    uuid: `{uuid-${build}}`,
    build_number: build,
    created_on: options.createdOn ?? `2026-01-01T10:${String(build % 60).padStart(2, "0")}:00Z`,
    target: {
      type: options.type ?? "pipeline_pullrequest_target",
      commit: { hash: options.hash ?? FULL },
      ...(options.selector ? { selector: options.selector } : {}),
      ...(options.prId === null ? {} : { pullrequest: { id: options.prId ?? 42 } }),
    },
    state: {
      name: state,
      ...(state === "COMPLETED" ? { result: { name: result } } : {}),
    },
    links: { html: { href: `https://bitbucket.org/acme/widgets/pipelines/results/${build}` } },
  };
}

function page(values: unknown[], next?: string) {
  return { pagelen: 100, values, ...(next ? { next } : {}) };
}

function serve(handler: (url: URL) => Response | undefined): void {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const result = handler(url);
    if (!result) throw new Error(`unexpected request: ${url.pathname}?${url.searchParams}`);
    return result;
  });
}

function isPrRequest(url: URL): boolean {
  return url.pathname === "/2.0/repositories/acme/widgets/pullrequests/42";
}

function isPipelineRequest(url: URL): boolean {
  return url.pathname === "/2.0/repositories/acme/widgets/pipelines";
}

let clock = 0;
let sleeps: number[] = [];

const now = () => clock;
const sleep = async (ms: number) => {
  sleeps.push(ms);
  clock += ms;
};

async function watch(
  options: Partial<WatchOptions> = {},
): Promise<{ outcome: WatchOutcome; progress: string[] }> {
  const progress: string[] = [];
  const outcome = await watchPullRequest(ctx, 42, {
    intervalSeconds: 10,
    timeoutSeconds: 60,
    now,
    sleep,
    progress: (line) => progress.push(line),
    ...options,
  });
  return { outcome, progress };
}

beforeEach(() => {
  clock = 0;
  sleeps = [];
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  process.exitCode = undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.exitCode = undefined;
});

describe("pr watch", () => {
  it("waits for delayed pipeline discovery, resolves an abbreviated hash and passes", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname === "/2.0/repositories/acme/widgets/commit/acdef1234567")
        return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        expect(url.searchParams.get("target.commit.hash")).toBe(FULL);
        expect(url.searchParams.get("sort")).toBe("-created_on");
        pipelineCalls++;
        return response(page(pipelineCalls === 1 ? [] : [pipeline(115929)]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch();

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.source).toEqual({
      repository: "acme/widgets",
      branch: "feat/watch",
      commit: FULL,
    });
    expect(outcome.output.pipelines).toEqual([
      {
        selector: "default",
        build: 115929,
        uuid: "{uuid-115929}",
        state: "completed",
        result: "successful",
        url: "https://bitbucket.org/acme/widgets/pipelines/results/115929",
      },
    ]);
    expect(pipelineCalls).toBe(3);
    expect(sleeps).toEqual([10_000]);
    expect(progress.some((line) => line.includes(`resolved ${RAW} to ${FULL}`))).toBe(true);
    // The resolved head is cached: only one commit request despite two polls.
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input).includes("/commit/")),
    ).toHaveLength(1);
  });

  it("only selects the exact PR target; shared SHA, branch and custom runs are ignored", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(101, { prId: 43 }),
          pipeline(102, { prId: null, type: "pipeline_ref_target" }),
          pipeline(103, {
            prId: null,
            type: "pipeline_ref_target",
            selector: { type: "custom", pattern: "deploy" },
          }),
          pipeline(104),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toHaveLength(1);
    expect(outcome.output.pipelines).toMatchObject([{ build: 104, state: "completed" }]);
  });

  it("never passes when a plausible PR target lacks its PR identity", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([pipeline(201), pipeline(202, { prId: null })]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("selects the newest run per selector, so a rerun replaces an older pass", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const rerun = pipeline(302, {
          createdOn: "2026-01-01T11:00:00Z",
          state: pipelineCalls === 1 ? "IN_PROGRESS" : "COMPLETED",
        });
        return response(page([
          pipeline(301, { createdOn: "2026-01-01T10:00:00Z" }),
          rerun,
        ]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch();

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([{ build: 302, state: "completed" }]);
    expect(progress.some((line) => line.includes("build 302 (default): in_progress"))).toBe(true);
    expect(progress.some((line) => line.includes("build 302 (default): completed/successful"))).toBe(true);
  });

  it("keeps watching an active selector so a newer rerun can replace an earlier failure", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const custom = pipeline(1602, {
          state: pipelineCalls === 1 ? "IN_PROGRESS" : "COMPLETED",
          selector: { type: "custom", pattern: "deploy" },
        });
        if (pipelineCalls === 1) return response(page([pipeline(1601, { result: "FAILED" }), custom]));
        const rerun = pipeline(1603, {
          createdOn: "2026-01-01T11:00:00Z",
          state: pipelineCalls === 2 ? "IN_PROGRESS" : "COMPLETED",
        });
        return response(page([pipeline(1601, { result: "FAILED" }), custom, rerun]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.reason).toBe("success");
    expect(pipelineCalls).toBe(4);
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 1602, state: "completed" },
      { selector: "default", build: 1603, state: "completed", result: "successful" },
    ]);
    expect(progress.some((line) => line.includes("build 1602 (custom:deploy): in_progress"))).toBe(true);
  });

  it("times out as pending with per-run states when a selector stays active after a failure", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(1701, { result: "ERROR" }),
          pipeline(1702, {
            state: "PAUSED",
            selector: { type: "custom", pattern: "deploy" },
          }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("pending");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 1702, state: "paused" },
      { selector: "default", build: 1701, state: "completed", result: "error" },
    ]);
  });

  it("does not return the previous head's pass when the PR closes on a new head", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        if (prCalls === 1) return response(prPayload());
        return response(prPayload({ state: "MERGED", hash: RAW_B }));
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(1801)]));
      return undefined;
    });

    const { outcome } = await watch();

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("pr-closed");
    expect(outcome.output.pipelines).toEqual([]);
    expect(outcome.output.pull_request).toMatchObject({ state: "merged" });
  });

  it("rejects a pull request state it cannot interpret instead of reporting it closed", async () => {
    const unreadable = [
      prPayload({ state: "PENDING" }),
      { ...prPayload(), state: undefined },
    ];
    for (const pr of unreadable) {
      serve((url) => {
        if (isPrRequest(url)) return response(pr);
        if (url.pathname.includes("/commit/")) return response({ hash: FULL });
        if (isPipelineRequest(url)) return response(page([pipeline(1851)]));
        return undefined;
      });

      await expect(watch({ timeoutSeconds: 60 })).rejects.toThrow("incomplete pull request");
    }
  });

  it("drops an unidentified run once a later poll reports its matching PR id", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page(pipelineCalls === 1 ? [pipeline(1901, { prId: null })] : [pipeline(1901)]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.unidentified_pipelines).toBeUndefined();
    expect(pipelineCalls).toBe(3);
  });

  it("reports the new head's own result instead of the old head's pass", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload({ hash: prCalls === 1 ? RAW : RAW_B }));
      }
      if (url.pathname.includes("/commit/"))
        return response({ hash: url.pathname.endsWith(RAW_B) ? FULL_B : FULL });
      if (isPipelineRequest(url)) {
        const sha = url.searchParams.get("target.commit.hash");
        return sha === FULL_B
          ? response(page([pipeline(2302, { hash: FULL_B, result: "FAILED" })]))
          : response(page([pipeline(2301)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.source).toMatchObject({ commit: FULL_B });
    expect(outcome.output.pipelines).toMatchObject([{ build: 2302, result: "failed" }]);
    expect(prCalls).toBe(5);
  });

  it("returns the verdict established on the head that then closed", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload({ state: prCalls === 1 ? "OPEN" : "MERGED" }));
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(2401)]));
      return undefined;
    });

    const { outcome } = await watch();

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.pull_request).toMatchObject({ state: "merged" });
    expect(prCalls).toBe(3);
  });

  it("reports an unidentified target as inconclusive when pagination stalls at the deadline", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") {
          clock = 10_000;
          return response(page([]));
        }
        clock = 9_000;
        return response(page([pipeline(2501, { prId: null })], next));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 10 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("refuses a pagination link that resolves outside the pipeline list", async () => {
    const requested: string[] = [];
    serve((url) => {
      requested.push(url.href);
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(
          page([pipeline(2601)], "https://api.bitbucket.org/2.0/http:evil.com/"),
        );
      return undefined;
    });

    await expect(watch({ timeoutSeconds: 60 })).rejects.toThrow(
      "Bitbucket returned a pagination link outside this pipeline list",
    );
    expect(requested.map((href) => new URL(href).origin)).toEqual(
      requested.map(() => "https://api.bitbucket.org"),
    );
  });

  it("reports the fork source of a PR first observed closed", async () => {
    serve((url) =>
      isPrRequest(url)
        ? response(prPayload({ state: "DECLINED", repo: "acme/fork", branch: "fix/fork" }))
        : undefined,
    );

    const { outcome } = await watch();

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("pr-closed");
    expect(outcome.output.source).toEqual({
      repository: "acme/fork",
      branch: "fix/fork",
      commit: RAW,
    });
  });

  it("drops an unidentified run once a later poll conclusively excludes it", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(page([
          pipeline(2001, pipelineCalls === 1 ? { prId: null } : { prId: 43 }),
          pipeline(2002, { state: pipelineCalls === 1 ? "IN_PROGRESS" : "COMPLETED" }),
        ]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.unidentified_pipelines).toBeUndefined();
    expect(outcome.output.pipelines).toMatchObject([{ build: 2002, state: "completed" }]);
  });

  it("keeps retrying a short Retry-After until the deadline instead of a fixed cap", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls <= 7)
          return response({ error: { message: "rate limited" } }, 429, { "retry-after": "1" });
        return response(page([pipeline(2101)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(sleeps).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 1_000, 1_000]);
    expect(pipelineCalls).toBe(9);
  });

  it("follows a head change and ignores the previous head's result", async () => {
    let prCalls = 0;
    let pipelineBCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        // The first confirmation sees a new head; later reads see that head.
        return response(prPayload({ hash: prCalls === 2 ? RAW_B : prCalls === 1 ? RAW : RAW_B }));
      }
      if (url.pathname.includes("/commit/"))
        return response({ hash: url.pathname.endsWith(RAW_B) ? FULL_B : FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("target.commit.hash") === FULL_B) {
          pipelineBCalls++;
          return response(page(pipelineBCalls === 1 ? [] : [pipeline(402, { hash: FULL_B })]));
        }
        return response(page([pipeline(401, { hash: FULL })]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch();

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.source).toMatchObject({ commit: FULL_B });
    expect(outcome.output.pipelines).toMatchObject([{ build: 402 }]);
    expect(progress.some((line) => line.includes(`head changed from ${RAW} to ${RAW_B}`))).toBe(true);
  });

  it("keeps a remembered selector when a later poll omits it, so it cannot turn into a pass", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1)
          return response(page([
            pipeline(601, { state: "IN_PROGRESS" }),
            pipeline(602, { state: "IN_PROGRESS", selector: { type: "custom", pattern: "deploy" } }),
          ]));
        if (pipelineCalls === 2)
          return response(page([
            pipeline(601),
            pipeline(602, { state: "IN_PROGRESS", selector: { type: "custom", pattern: "deploy" } }),
          ]));
        return response(page([pipeline(601)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 25 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 602, state: "in_progress" },
      { selector: "default", build: 601, state: "completed", result: "successful" },
    ]);
    expect(sleeps).toEqual([10_000, 10_000, 5_000]);
  });

  it("keeps an unidentified PR target ambiguous even when a later poll omits it", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page(pipelineCalls === 1 ? [pipeline(701), pipeline(702, { prId: null })] : [pipeline(701)]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("does not report an older failure when a newer unidentified rerun could replace it", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(2601, { result: "FAILED", createdOn: "2026-01-01T10:00:00Z" }),
          pipeline(2602, { prId: null, createdOn: "2026-01-01T11:00:00Z" }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("does not return an older failure when the PR closes with a newer unidentified rerun", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prCalls === 1 ? prPayload() : prPayload({ state: "MERGED" }));
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(2611, { result: "FAILED", createdOn: "2026-01-01T10:00:00Z" }),
          pipeline(2612, { prId: null, createdOn: "2026-01-01T11:00:00Z" }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("pr-closed");
  });

  it("keeps an older unidentified target inconclusive next to a newer matching run", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(2701, { prId: null, createdOn: "2026-01-01T10:00:00Z" }),
          pipeline(2702, { createdOn: "2026-01-01T11:00:00Z" }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("keeps an unidentified target without a run key inconclusive", async () => {
    let pipelineCalls = 0;
    const anonymous = { ...pipeline(2801, { prId: null }), uuid: undefined, build_number: undefined };
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(page(pipelineCalls === 1 ? [anonymous] : [pipeline(2802)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("does not claim no matching pipeline when the first poll never lists pipelines", async () => {
    serve((url) => {
      if (isPrRequest(url)) {
        clock = 10_000;
        return response(prPayload());
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 10 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("does not report a pending run when a found pass is never rechecked", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        if (prCalls === 1) return response(prPayload());
        clock = 60_000;
        return undefined;
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(2901)]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("does not report no matching pipeline when a later poll scan is incomplete", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) return response(page([]));
        clock = 20_000;
        return response(page([], next));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 20 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("turns a stalled request into an inconclusive result at the deadline", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((input, init) => {
        const url = new URL(String(input));
        if (!isPrRequest(url)) return Promise.reject(new Error(`unexpected request: ${url.pathname}`));
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      });

      const pending = watch({ timeoutSeconds: 5 });
      await vi.advanceTimersByTimeAsync(5_000);
      const { outcome } = await pending;

      expect(outcome.exitCode).toBe(3);
      expect(outcome.output.result).toBe("inconclusive");
      expect(outcome.output.reason).toBe("unconfirmed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires every selected selector to finish before passing", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(501),
          pipeline(502, {
            state: "IN_PROGRESS",
            selector: { type: "custom", pattern: "deploy" },
          }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 25 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("pending");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 502, state: "in_progress" },
      { selector: "default", build: 501 },
    ]);
  });

  it.each([
    ["FAILED", "failed", 1],
    ["ERROR", "error", 1],
    ["STOPPED", "stopped", 1],
    ["EXPIRED", "expired", 1],
    ["UNRECOGNIZED", "unknown", 1],
  ])("surfaces %s as a distinct non-passing result", async (result, reason, exitCode) => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(601, { result })]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(exitCode);
    expect(outcome.output.result).toBe("fail");
    expect(outcome.output.reason).toBe(reason);
  });

  it("keeps polling a paused run and times out with a distinct pending reason", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(701, { state: "PENDING" })]));
      return undefined;
    });

    const { outcome, progress } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("pending");
    expect(sleeps).toEqual([10_000, 10_000, 10_000]);
    expect(progress.filter((line) => line.includes("build 701"))).toHaveLength(1);
  });

  it("bounds the final sleep by the deadline", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(801, { state: "IN_PROGRESS" })]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(8);
    expect(sleeps).toEqual([10_000, 5_000]);
  });

  it("reports no matching pipeline when only other target types exist", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(901, { prId: null, type: "pipeline_ref_target" }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("no-matching-pipeline");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("waits out a 429 using Retry-After, then passes", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) return response({ error: { message: "rate limited" } }, 429, { "retry-after": "3" });
        return response(page([pipeline(1001)]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    expect(sleeps).toEqual([3_000]);
    expect(progress.some((line) => line.includes("rate limited"))).toBe(true);
    expect(pipelineCalls).toBe(3);
  });

  it("stops without a verdict when rate limiting outlasts the deadline", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response({ error: {} }, 429, { "retry-after": "60" });
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 10 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("rate-limited");
    expect(sleeps).toEqual([]);
  });

  it("returns interrupted without a verdict when signalled before the first poll", async () => {
    serve(() => response(prPayload()));
    const controller = new AbortController();
    controller.abort();

    const { outcome, progress } = await watch({ signal: controller.signal });

    expect(outcome.exitCode).toBe(130);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("interrupted");
    expect(progress[0]).toContain("watching PR 42");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("interrupts a wait when the signal aborts during sleep", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(1101, { state: "IN_PROGRESS" })]));
      return undefined;
    });
    const controller = new AbortController();
    const abortingSleep = async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
      controller.abort();
    };

    const { outcome } = await watch({ signal: controller.signal, sleep: abortingSleep });

    expect(outcome.exitCode).toBe(130);
    expect(outcome.output.reason).toBe("interrupted");
  });

  it("exits without a verdict when the PR is closed before a result", async () => {
    serve((url) =>
      isPrRequest(url) ? response(prPayload({ state: "MERGED" })) : undefined,
    );

    const { outcome } = await watch();

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("pr-closed");
    expect(outcome.output.pull_request).toMatchObject({ state: "merged", url: PR_URL });
  });

  it("keeps a verdict established before the PR closed", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload({ state: prCalls >= 2 ? "MERGED" : "OPEN" }));
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(1201)]));
      return undefined;
    });

    const { outcome } = await watch();

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.pull_request).toMatchObject({ state: "merged" });
  });

  it("follows pagination instead of trusting the first page", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response(page([pipeline(1301)]));
        return response(page([], next));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([{ build: 1301 }]);
  });

  it("follows pagination past ten pages to the matching run", async () => {
    const pipelinePage = (pageNo: number) =>
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=${pageNo + 1}&sort=-created_on&target.commit.hash=${FULL}`;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        const pageNo = Number(url.searchParams.get("page") ?? "1");
        return pageNo >= 12
          ? response(page([pipeline(3001)]))
          : response(page([], pipelinePage(pageNo)));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([{ build: 3001 }]);
    expect(
      fetchMock.mock.calls.filter(([input]) => isPipelineRequest(new URL(String(input)))),
    ).toHaveLength(24);
  });

  it("detects a rerun that appears ahead of the page just read", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    let scans = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response(page([]));
        scans++;
        return response(
          scans === 1
            ? page([pipeline(3401)], next)
            : page(
                [
                  pipeline(3402, { result: "FAILED", createdOn: "2026-01-01T11:00:00Z" }),
                  pipeline(3401),
                ],
                next,
              ),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([{ build: 3402, result: "failed" }]);
  });

  it("does not confirm a verdict with a response that arrives after the deadline", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        if (prCalls === 2) clock = 60_000;
        return response(prPayload());
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(3501)]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("rechecks the head after the confirmation scan before reporting a result", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload({ hash: prCalls <= 2 ? RAW : RAW_B }));
      }
      if (url.pathname.includes("/commit/"))
        return response({ hash: url.pathname.endsWith(RAW_B) ? FULL_B : FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("target.commit.hash") === FULL_B)
          return response(page([pipeline(3801, { hash: FULL_B, result: "FAILED" })]));
        return response(page([pipeline(3802, { hash: FULL })]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.source).toMatchObject({ commit: FULL_B });
    expect(outcome.output.pipelines).toMatchObject([{ build: 3801, result: "failed" }]);
  });

  it("rescans before using a verdict established when the PR closes", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    let prCalls = 0;
    let scans = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload({ state: prCalls === 1 ? "OPEN" : "MERGED" }));
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response(page([]));
        scans++;
        return response(
          scans === 1
            ? page([pipeline(3901)], next)
            : page(
                [
                  pipeline(3902, { result: "FAILED", createdOn: "2026-01-01T11:00:00Z" }),
                  pipeline(3901),
                ],
                next,
              ),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([{ build: 3902, result: "failed" }]);
  });

  it("clears an unidentified run when a later poll supplies its UUID", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) {
          const keyless: Record<string, unknown> = pipeline(3701, {
            prId: null,
            state: "IN_PROGRESS",
          });
          delete keyless["uuid"];
          return response(page([keyless]));
        }
        return response(page([pipeline(3701)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.unidentified_pipelines).toBeUndefined();
  });

  it("resumes polling when the PR reopens during the confirmation scan", async () => {
    const prStates = ["OPEN", "DECLINED", "OPEN"];
    let scans = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        const state = prStates.shift() ?? "OPEN";
        return response(prPayload({ state }));
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        scans++;
        return response(
          scans <= 2
            ? page([pipeline(4001)])
            : page([
                pipeline(4002, { result: "FAILED", createdOn: "2026-01-01T11:00:00Z" }),
                pipeline(4001),
              ]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([{ build: 4002, result: "failed" }]);
  });

  it("resumes polling when a closed PR reopens while its verdict is rescanned", async () => {
    const prStates = ["OPEN", "DECLINED", "OPEN", "DECLINED", "DECLINED", "OPEN"];
    let scans = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        const state = prStates.shift() ?? "OPEN";
        return response(prPayload({ state }));
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        scans++;
        return response(
          scans <= 3
            ? page([pipeline(4101)])
            : page([
                pipeline(4102, { result: "FAILED", createdOn: "2026-01-01T11:00:00Z" }),
                pipeline(4101),
              ]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([{ build: 4102, result: "failed" }]);
  });

  it("clears an unidentified run when a later poll identifies it by build only", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1)
          return response(page([pipeline(4201, { prId: null, state: "IN_PROGRESS" })]));
        const keyless: Record<string, unknown> = pipeline(4201);
        delete keyless["uuid"];
        return response(page([keyless]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.unidentified_pipelines).toBeUndefined();
  });

  it("rejects a pipeline page without a value list instead of passing", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response({ pagelen: 100 });
        return response(page([pipeline(3101)], next));
      }
      return undefined;
    });

    await expect(watch({ timeoutSeconds: 60 })).rejects.toThrow("incomplete pipeline page");
  });

  it("rejects a pagination link that is not a URL", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response({ pagelen: 100, values: [], next: 5 });
      return undefined;
    });

    await expect(watch({ timeoutSeconds: 60 })).rejects.toThrow("invalid pagination link");
  });

  it("rejects a pagination link that repeats", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([], next));
      return undefined;
    });

    await expect(watch({ timeoutSeconds: 60 })).rejects.toThrow("repeating pagination link");
  });

  it("rejects a malformed pipeline entry instead of passing", async () => {
    const malformed = [
      null,
      {
        uuid: "{uuid-3302}",
        build_number: 3302,
        state: { name: "COMPLETED", result: { name: "FAILED" } },
      },
    ];
    for (const entry of malformed) {
      serve((url) => {
        if (isPrRequest(url)) return response(prPayload());
        if (url.pathname.includes("/commit/")) return response({ hash: FULL });
        if (isPipelineRequest(url)) return response(page([pipeline(3301), entry]));
        return undefined;
      });

      await expect(watch({ timeoutSeconds: 60 })).rejects.toThrow("incomplete pipeline entry");
    }
  });

  it("rejects a matching run whose consumed fields are incomplete", async () => {
    const incomplete = [
      pipeline(3601, { type: "" }),
      pipeline(3601, { createdOn: "" }),
      pipeline(3601, { selector: { type: "", pattern: "deploy" } }),
      pipeline(3601, { selector: { type: "custom" } }),
    ];
    for (const entry of incomplete) {
      serve((url) => {
        if (isPrRequest(url)) return response(prPayload());
        if (url.pathname.includes("/commit/")) return response({ hash: FULL });
        if (isPipelineRequest(url)) return response(page([entry]));
        return undefined;
      });

      await expect(watch({ timeoutSeconds: 60 })).rejects.toThrow("incomplete pipeline entry");
    }
  });

  it("orders runs by parsed timestamps rather than string order", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(3200, { createdOn: "2026-01-01T10:00:00.100Z", result: "FAILED" }),
          pipeline(3201, { createdOn: "2026-01-01T10:00:00Z" }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([{ build: 3200, result: "failed" }]);
  });

  it("does not report no matching pipeline when a later poll stops before listing", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        if (prCalls >= 2) {
          clock = 20_000;
          throw new Error("socket hang up");
        }
        return response(prPayload());
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 20 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("returns to polling without scanning when confirmation sees a new head", async () => {
    const scanned: string[] = [];
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload({ hash: prCalls === 1 ? RAW : RAW_B }));
      }
      if (url.pathname.includes("/commit/"))
        return response({ hash: url.pathname.endsWith(RAW_B) ? FULL_B : FULL });
      if (isPipelineRequest(url)) {
        const sha = url.searchParams.get("target.commit.hash");
        scanned.push(sha ?? "");
        // Bitbucket rejects a pipeline listing without a commit filter.
        if (!sha) return response({ error: { message: "Invalid commit hash" } }, 400);
        return sha === FULL_B
          ? response(page([pipeline(4301, { hash: FULL_B })]))
          : response(page([pipeline(4302, { hash: FULL, result: "FAILED" })]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(scanned).not.toContain("");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([{ build: 4301 }]);
  });

  it("drops a selected run once a later scan identifies it as another PR", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(page([pipeline(4401, { prId: pipelineCalls === 1 ? 42 : 43 })]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("does not pass when an excluded rerun drops the selector's older failure", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const failed = pipeline(6001, { result: "FAILED", createdOn: "2026-01-01T10:00:00Z" });
        const selected = pipeline(6002, { createdOn: "2026-01-01T11:00:00Z" });
        const deploy = pipeline(6003, {
          createdOn: "2026-01-01T12:00:00Z",
          selector: { type: "custom", pattern: "deploy" },
        });
        if (pipelineCalls === 1) return response(page([deploy, selected, failed]));
        if (pipelineCalls === 2)
          return response(page([deploy, selected, pipeline(6002, { prId: 43 }), failed]));
        return response(page([deploy]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 6003 },
      { selector: "default", build: 6001, result: "failed" },
    ]);
  });

  it("propagates an excluded run's build number to its later keyless snapshot", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) {
          const unidentified: Record<string, unknown> = pipeline(6101, { prId: 43 });
          delete unidentified["build_number"];
          return response(page([unidentified]));
        }
        if (pipelineCalls === 2) return response(page([pipeline(6101, { prId: 43 })]));
        const keyless: Record<string, unknown> = pipeline(6101);
        delete keyless["uuid"];
        return response(page([keyless]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("no-matching-pipeline");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("keeps a gap when an excluded snapshot hides an older page candidate", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const deploy = pipeline(6502, {
          createdOn: "2026-01-01T12:00:00Z",
          selector: { type: "custom", pattern: "deploy" },
        });
        if (pipelineCalls === 1)
          return response(page([
            pipeline(6501, { createdOn: "2026-01-01T10:00:00Z" }),
            deploy,
          ]));
        if (pipelineCalls === 2)
          return response(page([
            deploy,
            pipeline(6503, { createdOn: "2026-01-01T11:00:00Z" }),
            pipeline(6503, { prId: 43, createdOn: "2026-01-01T11:00:00Z" }),
          ]));
        return response(page([deploy]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 6502 },
      { selector: "default", build: 6501 },
    ]);
  });

  it("keeps a selected run's evicted aliases excluded", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) return response(page([pipeline(6401)]));
        if (pipelineCalls === 2) {
          const aliasOnly: Record<string, unknown> = pipeline(6401, { prId: 43 });
          delete aliasOnly["build_number"];
          return response(page([aliasOnly]));
        }
        const keyless: Record<string, unknown> = pipeline(6401);
        delete keyless["uuid"];
        return response(page([keyless]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("keeps a gap when the re-established candidate is excluded later in the scan", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const deploy = pipeline(6602, {
          createdOn: "2026-01-01T12:00:00Z",
          selector: { type: "custom", pattern: "deploy" },
        });
        if (pipelineCalls === 1) return response(page([deploy, pipeline(6601, { result: "FAILED" })]));
        if (pipelineCalls === 2) return response(page([deploy, pipeline(6601, { prId: 43 })]));
        return response(page([
          deploy,
          pipeline(6603, { createdOn: "2026-01-01T11:00:00Z" }),
          pipeline(6603, { prId: 43, createdOn: "2026-01-01T11:00:00Z" }),
        ]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([{ selector: "custom:deploy", build: 6602 }]);
  });

  it("clears an exclusion gap when a fresh scan re-establishes a qualifying run", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const failed = pipeline(6301, { result: "FAILED", createdOn: "2026-01-01T10:00:00Z" });
        const selected = pipeline(6302, { createdOn: "2026-01-01T11:00:00Z" });
        if (pipelineCalls === 1) return response(page([selected, failed]));
        if (pipelineCalls === 2)
          return response(page([selected, pipeline(6302, { prId: 43 }), failed]));
        return response(page([failed]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([{ build: 6301, result: "failed" }]);
  });

  it("keeps a gap when only an excluded candidate hides the retained run", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const deploy = pipeline(6702, {
          createdOn: "2026-01-01T12:00:00Z",
          selector: { type: "custom", pattern: "deploy" },
        });
        const retained = pipeline(6701, { createdOn: "2026-01-01T10:00:00Z" });
        const hiding = (build: number, hour: string) => [
          pipeline(build, { createdOn: `2026-01-01T${hour}:00:00Z` }),
          pipeline(build, { prId: 43, createdOn: `2026-01-01T${hour}:00:00Z` }),
        ];
        if (pipelineCalls === 1) return response(page([deploy, retained]));
        if (pipelineCalls === 2) return response(page([retained, ...hiding(6703, "11")]));
        if (pipelineCalls === 3) return response(page([retained, ...hiding(6705, "13")]));
        return response(page(hiding(6705, "13")));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 6702 },
      { selector: "default", build: 6701 },
    ]);
  });

  it("keeps a run's uuid when a later snapshot omits it", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const deploy = pipeline(6802, {
          state: pipelineCalls < 4 ? "IN_PROGRESS" : "COMPLETED",
          createdOn: "2026-01-01T12:00:00Z",
          selector: { type: "custom", pattern: "deploy" },
        });
        const keyless: Record<string, unknown> = pipeline(6801);
        delete keyless["uuid"];
        const aliasOnly: Record<string, unknown> = pipeline(6801, { prId: 43 });
        delete aliasOnly["build_number"];
        if (pipelineCalls === 1) return response(page([pipeline(6801), deploy]));
        if (pipelineCalls === 2) return response(page([keyless, deploy]));
        if (pipelineCalls === 3) return response(page([keyless, deploy, aliasOnly]));
        return response(page([keyless, deploy]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 6802 },
    ]);
  });

  it("updates a nonterminal run's state while keeping a completed run completed", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const active = pipeline(6201, { state: pipelineCalls === 1 ? "PENDING" : "IN_PROGRESS" });
        const other = pipeline(6202, { selector: { type: "custom", pattern: "deploy" } });
        return response(page([active, other]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 6202, state: "completed" },
      { selector: "default", build: 6201, state: "in_progress" },
    ]);
    expect(progress.some((line) => line.includes("build 6201 (default): pending"))).toBe(true);
    expect(progress.some((line) => line.includes("build 6201 (default): in_progress"))).toBe(true);
  });

  it("carries an unidentified run's build alias into exclusion", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const unknown = pipeline(6901, { prId: null });
        const aliasOnly: Record<string, unknown> = pipeline(6901, { prId: 43 });
        delete aliasOnly["build_number"];
        const keyless: Record<string, unknown> = pipeline(6901);
        delete keyless["uuid"];
        if (pipelineCalls === 1) return response(page([unknown]));
        if (pipelineCalls === 2) return response(page([aliasOnly]));
        if (pipelineCalls === 3) return response(page([keyless]));
        return response(page([]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.reason).toBe("no-matching-pipeline");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("keeps an unidentified run's uuid when a build-only snapshot resolves it", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const keyless: Record<string, unknown> = pipeline(7001);
        delete keyless["uuid"];
        const aliasOnly: Record<string, unknown> = pipeline(7001, { prId: 43 });
        delete aliasOnly["build_number"];
        if (pipelineCalls === 1) return response(page([pipeline(7001, { prId: null })]));
        if (pipelineCalls === 2) return response(page([keyless]));
        if (pipelineCalls === 3) return response(page([aliasOnly]));
        return response(page([]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("keeps a selected run's uuid when a snapshot omits it, so a later exclusion still evicts it", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        // Another selector stays active until the excluded snapshot arrives, so
        // the pass cannot be confirmed before the alias is exercised.
        const deploy = pipeline(7102, {
          selector: { type: "custom", pattern: "deploy" },
          state: pipelineCalls < 3 ? "IN_PROGRESS" : "COMPLETED",
        });
        const keyless: Record<string, unknown> = pipeline(7101);
        delete keyless["uuid"];
        if (pipelineCalls === 1) return response(page([pipeline(7101), deploy]));
        if (pipelineCalls === 2) return response(page([keyless, deploy]));
        if (pipelineCalls === 3) {
          const aliasOnly: Record<string, unknown> = pipeline(7101, { prId: 43 });
          delete aliasOnly["build_number"];
          return response(page([keyless, deploy, aliasOnly]));
        }
        return response(page([keyless, deploy]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([{ selector: "custom:deploy", build: 7102 }]);
    expect(outcome.output.unidentified_pipelines).toBeUndefined();
  });

  it("keeps a known custom run out of the default selector when a snapshot drops its identity", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const deploy = pipeline(7402, {
          createdOn: "2026-01-01T12:00:00Z",
          selector: { type: "custom", pattern: "deploy" },
        });
        const failed = pipeline(7401, { result: "FAILED", createdOn: "2026-01-01T10:00:00Z" });
        if (pipelineCalls === 1) return response(page([deploy, failed]));
        const partial = pipeline(7402, { prId: null, createdOn: "2026-01-01T12:00:00Z" });
        delete (partial as Record<string, unknown>)["uuid"];
        delete (partial.target as Record<string, unknown>)["selector"];
        return response(page([partial, failed]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 7402 },
      { selector: "default", build: 7401, result: "failed" },
    ]);
  });

  it("reconciles a known run observed again without build, ordering or state fields", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const deploy = pipeline(7502, {
          selector: { type: "custom", pattern: "deploy" },
          state: pipelineCalls < 3 ? "IN_PROGRESS" : "COMPLETED",
        });
        const uuidOnly: Record<string, unknown> = pipeline(7501);
        delete uuidOnly["build_number"];
        delete uuidOnly["created_on"];
        delete uuidOnly["state"];
        if (pipelineCalls === 1) return response(page([pipeline(7501), deploy]));
        if (pipelineCalls === 2) return response(page([uuidOnly, deploy]));
        return response(page([pipeline(7501), deploy]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 7502, state: "completed" },
      { selector: "default", build: 7501, state: "completed", uuid: "{uuid-7501}" },
    ]);
  });

  it("resolves a partial duplicate listed after the identified run on the same page", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        const partial: Record<string, unknown> = pipeline(7601, { prId: null });
        delete partial["build_number"];
        delete partial["created_on"];
        return response(page([pipeline(7601), partial]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.unidentified_pipelines).toBeUndefined();
  });

  it("keeps a partial duplicate of a superseded run from becoming an unidentified target", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const newest = pipeline(7801, { createdOn: "2026-01-01T12:00:00Z" });
        const superseded = pipeline(7802, {
          createdOn: "2026-01-01T11:00:00Z",
          result: "FAILED",
        });
        if (pipelineCalls === 1) return response(page([newest, superseded]));
        if (pipelineCalls === 2) {
          const partial: Record<string, unknown> = pipeline(7802, {
            prId: null,
            createdOn: "2026-01-01T11:00:00Z",
            result: "FAILED",
          });
          delete partial["uuid"];
          return response(page([newest, partial]));
        }
        return response(page([newest]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.pipelines).toMatchObject([{ build: 7801, result: "successful" }]);
  });

  it("keeps a gap when only an older fresh candidate hides the retained run and is then excluded", async () => {
    const next =
      "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines" +
      `?pagelen=100&page=2&sort=-created_on&target.commit.hash=${FULL}`;
    let scan = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        const pageTwo = url.searchParams.get("page") === "2";
        if (!pageTwo) scan++;
        const deploy = (build: number, hour: string, extra: PipelineOptions = {}) =>
          pipeline(build, {
            createdOn: `2026-01-01T${hour}:00:00Z`,
            selector: { type: "custom", pattern: "deploy" },
            ...extra,
          });
        const retained = pipeline(7702, { createdOn: "2026-01-01T12:00:00Z" });
        if (scan === 1)
          return response(page([retained, deploy(7701, "11", { state: "IN_PROGRESS" })]));
        if (scan === 2) {
          if (pageTwo) return response(page([deploy(7703, "13")]));
          return response(page([
            retained,
            deploy(7701, "11", { state: "IN_PROGRESS" }),
            deploy(7701, "11", { prId: 43 }),
          ], next));
        }
        if (scan === 3) {
          if (pageTwo) return response(page([deploy(7699, "10", { prId: 43 })]));
          return response(page([retained, deploy(7699, "10")], next));
        }
        return response(page([]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 7703 },
      { selector: "default", build: 7702 },
    ]);
  });

  it("treats a partial duplicate of a selected run as the same run", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page([pipelineCalls === 1 ? pipeline(7201) : pipeline(7201, { prId: null })]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.unidentified_pipelines).toBeUndefined();
  });

  it("excludes the whole verified identity group when a later alias belongs to another PR", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const buildOnly = (build: number, extra: Record<string, unknown> = {}) => {
          const raw: Record<string, unknown> = pipeline(build, extra);
          delete raw["uuid"];
          return raw;
        };
        const deploy = pipeline(8009, {
          createdOn: "2026-01-01T09:00:00Z",
          selector: { type: "custom", pattern: "deploy" },
          state: pipelineCalls >= 6 ? "COMPLETED" : "IN_PROGRESS",
        });
        if (pipelineCalls === 1)
          return response(page([buildOnly(8001), pipeline(8002), deploy]));
        if (pipelineCalls === 2) {
          const link: Record<string, unknown> = pipeline(8001, { prId: null });
          link["uuid"] = "{uuid-8001-alias}";
          return response(page([link, pipeline(8002), deploy]));
        }
        if (pipelineCalls === 3) {
          const otherPr: Record<string, unknown> = pipeline(8001, { prId: 43 });
          otherPr["uuid"] = "{uuid-8001-alias}";
          delete otherPr["build_number"];
          return response(page([otherPr, pipeline(8002), deploy]));
        }
        if (pipelineCalls === 4)
          return response(page([buildOnly(8002, { prId: 43 }), deploy]));
        if (pipelineCalls === 5) return response(page([buildOnly(8001), deploy]));
        return response(page([buildOnly(8001), deploy]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toMatchObject([{ selector: "custom:deploy", build: 8009 }]);
  });

  it("keeps the known timestamp when a duplicate reports an unparseable one", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) return response(page([pipeline(8101)]));
        const duplicate: Record<string, unknown> = pipeline(8101);
        duplicate["created_on"] = "not-a-date";
        delete duplicate["build_number"];
        return response(page([duplicate]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "default", build: 8101, state: "completed", result: "successful" },
    ]);
  });

  it("does not let API redirects carry credentials off api.bitbucket.org", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(7301)]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(0);
    for (const [, init] of fetchMock.mock.calls) expect(init?.redirect).toBe("error");
  });

  it("does not let a stale page replace a completed run with an active one", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          pipelineCalls === 1
            ? page([pipeline(4501, { result: "FAILED", createdOn: "2026-01-01T11:00:00Z" })])
            : page([pipeline(4501, { state: "IN_PROGRESS", createdOn: "2026-01-01T10:00:00Z" })]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
  });

  it("stays inconclusive when a stale success repeats the failed build", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          pipelineCalls === 1
            ? page([pipeline(4601, { result: "FAILED", createdOn: "2026-01-01T11:00:00Z" })])
            : page([pipeline(4601, { result: "SUCCESSFUL", createdOn: "2026-01-01T10:00:00Z" })]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("stays inconclusive when a later success repeats a failed build", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          pipelineCalls === 1
            ? page([pipeline(4651, { result: "FAILED", createdOn: "2026-01-01T10:00:00Z" })])
            : page([pipeline(4651, { result: "SUCCESSFUL", createdOn: "2026-01-01T11:00:00Z" })]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("keeps a later terminal result for the same build when the timestamp does not move", async () => {
    const at = "2026-01-01T10:00:00Z";
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const raw = pipeline(4701, { createdOn: at });
        return response(
          page([pipelineCalls === 1 ? { ...raw, state: { name: "COMPLETED" } } : raw]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.reason).toBe("success");
  });

  it("repeats the confirmation when a newer run replaces the confirmed one", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) return response(page([pipeline(4801)]));
        if (pipelineCalls === 2) return response(page([pipeline(4802)]));
        return response(page([pipeline(4803, { result: "FAILED" }), pipeline(4802)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([{ build: 4803, result: "failed" }]);
  });

  it("stays inconclusive when terminal snapshots of one build disagree", async () => {
    const at = "2026-01-01T10:00:00Z";
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const snapshot = pipeline(4651, {
          createdOn: at,
          ...(pipelineCalls === 1 ? { result: "FAILED" } : {}),
        });
        return response(page([snapshot]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
    expect(outcome.output.pipelines).toMatchObject([{ build: 4651, result: "failed" }]);
  });

  it("stays inconclusive when one page repeats a build with another result", async () => {
    const at = "2026-01-01T10:00:00Z";
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        return response(
          page([pipeline(5001, { createdOn: at, result: "FAILED" }), pipeline(5001, { createdOn: at })]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("does not select a run a later entry of the same page excludes", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        return response(page([pipeline(5301), pipeline(5301, { prId: 43 })]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("does not reinstate an excluded run from a later matching snapshot", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          pipelineCalls === 1
            ? page([pipeline(5401), pipeline(5401, { prId: 43 })])
            : page([pipeline(5401)]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("resolves an abbreviated head in the fork source repository", async () => {
    const requested: string[] = [];
    serve((url) => {
      requested.push(url.pathname);
      if (isPrRequest(url)) return response(prPayload({ repo: "acme/fork" }));
      if (url.pathname === "/2.0/repositories/acme/fork/commit/acdef1234567")
        return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(1401)]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.source).toMatchObject({ repository: "acme/fork", commit: FULL });
    expect(requested).toContain("/2.0/repositories/acme/fork/commit/acdef1234567");
    // Pipelines are discovered in the PR (destination) repository.
    expect(requested).toContain("/2.0/repositories/acme/widgets/pipelines");
    expect(requested).not.toContain("/2.0/repositories/acme/fork/pipelines");
  });

  it("wires exit codes and output through the CLI command", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(1501)]));
      return undefined;
    });

    const output = await prCommand(["watch", "42", "--timeout", "60"], ctx);

    expect(output.result).toBe("pass");
    expect(process.exitCode).toBeUndefined();
  });

  it("rejects invalid watch flags before any request", async () => {
    await expect(prCommand(["watch", "42", "--interval", "abc"], ctx)).rejects.toThrow(
      "--interval must be an integer from 1 to 300",
    );
    await expect(prCommand(["watch", "42", "--timeout", "0"], ctx)).rejects.toThrow(
      "--timeout must be an integer from 1 to 86400",
    );
    await expect(prCommand(["watch", "42", "--timeout", "86401"], ctx)).rejects.toThrow(
      "--timeout must be an integer from 1 to 86400",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
