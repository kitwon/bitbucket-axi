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
      selector: options.selector ?? { type: "default" },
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

  it("rechecks a failure and follows a newer attempt on the same head", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        const rerun = pipeline(1603, {
          createdOn: "2026-01-01T11:00:00Z",
          state: pipelineCalls >= 4 ? "COMPLETED" : "IN_PROGRESS",
        });
        if (pipelineCalls === 1) return response(page([pipeline(1601, { result: "FAILED" })]));
        return response(page([pipeline(1601, { result: "FAILED" }), rerun]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.result).toBe("pass");
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "default", build: 1603, state: "completed", result: "successful" },
    ]);
  });

  it("watches the selector named by --selector", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(1611, { result: "FAILED" }),
          pipeline(1612, { selector: { type: "custom", pattern: "deploy" } }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15, selector: "custom:deploy" });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 1612, state: "completed" },
    ]);
  });

  it("times out as pending when the selected selector stays active after a failure", async () => {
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

    const { outcome } = await watch({ timeoutSeconds: 15, selector: "custom:deploy" });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.result).toBe("pending");
    expect(outcome.output.reason).toBe("pending");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "custom:deploy", build: 1702, state: "paused" },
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

  it("keeps an unidentified run inconclusive even after a later poll reports its PR id", async () => {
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

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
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

  it("keeps an unidentified run inconclusive even when a later poll excludes it", async () => {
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

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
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

  it("asks for a selector when several qualify instead of guessing", async () => {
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

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("selector-required");
    expect(outcome.output.pipelines).toEqual([]);
    expect(outcome.output.help).toEqual(
      expect.arrayContaining([expect.stringContaining("--selector")]),
    );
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

  it("keeps an unidentified run inconclusive after a later poll supplies its UUID", async () => {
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

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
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

  it("keeps an unidentified run inconclusive after a later poll identifies it by build", async () => {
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

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("stays inconclusive when a pipeline page has no value list", async () => {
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

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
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

  it("stays inconclusive on a malformed pipeline entry instead of passing", async () => {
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

      const { outcome } = await watch({ timeoutSeconds: 60 });

      expect(outcome.exitCode).toBe(3);
      expect(outcome.output.reason).toBe("unconfirmed");
    }
  });

  it("stays inconclusive on a matching run whose consumed fields are incomplete", async () => {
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

      const { outcome } = await watch({ timeoutSeconds: 60 });

      expect(outcome.exitCode).toBe(3);
      expect(outcome.output.reason).toBe("unconfirmed");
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

  it("updates the selected run's state while it stays active", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(page([
          pipeline(6201, { state: pipelineCalls === 1 ? "PENDING" : "IN_PROGRESS" }),
        ]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "default", build: 6201, state: "in_progress" },
    ]);
    expect(progress.some((line) => line.includes("watching build 6201 (default): pending"))).toBe(true);
    expect(progress.some((line) => line.includes("watching build 6201 (default): in_progress"))).toBe(true);
  });

  it("keeps an unidentified run inconclusive after its aliases stop matching", async () => {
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

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("keeps a partial duplicate of a superseded run from ever passing", async () => {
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

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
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
    expect(sleeps).toContain(10_000);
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
  it("confirms a same-head failure after a fresh scan and reports the selected pipeline", async () => {
    let prCalls = 0;
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload());
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(page([pipeline(4501, { result: "FAILED" })]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.output.reason).toBe("failed");
    expect(outcome.output.pipelines).toMatchObject([
      { selector: "default", build: 4501, state: "completed", result: "failed" },
    ]);
    expect(progress.some((line) => line.includes("build 4501 (default): completed/failed"))).toBe(
      true,
    );
    expect(pipelineCalls).toBe(2);
    expect(prCalls).toBeGreaterThanOrEqual(2);
  });

  it("rechecks the PR and follows a new head after a failed run", async () => {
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
          ? response(page([pipeline(4602, { hash: FULL_B })]))
          : response(page([pipeline(4601, { result: "FAILED" })]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.reason).toBe("success");
    expect(outcome.output.source).toMatchObject({ commit: FULL_B });
    expect(outcome.output.pipelines).toMatchObject([{ build: 4602, result: "successful" }]);
  });

  it("keeps a matching abbreviated target hash unresolved instead of ignoring it", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(5101, { createdOn: "2026-01-01T10:00:00Z" }),
          pipeline(5102, {
            hash: RAW,
            result: "FAILED",
            createdOn: "2026-01-01T11:00:00Z",
          }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("identity-unresolved");
    expect(outcome.output.unidentified_pipelines).toBe(1);
  });

  it("stays inconclusive when one build reports contradictory terminal results", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page([pipeline(5201, { result: pipelineCalls === 1 ? "FAILED" : "SUCCESSFUL" })]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("stays inconclusive when one build appears under two selectors", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(5301),
          pipeline(5301, { selector: { type: "custom", pattern: "deploy" } }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("keeps a build seen under two selectors inconclusive after a rerun supersedes it", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        return response(
          page([
            pipeline(7251, { createdOn: "2026-01-01T10:00:00Z" }),
            pipeline(7251, {
              createdOn: "2026-01-01T10:00:00Z",
              selector: { type: "custom", pattern: "deploy" },
            }),
            pipeline(7252, { createdOn: "2026-01-01T11:00:00Z" }),
          ]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30, selector: "default" });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("reports a newer clean rerun even when an older build conflicted", async () => {
    const at = "2026-01-01T10:00:00Z";
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([
          pipeline(5401, { createdOn: at, result: "FAILED" }),
          pipeline(5401, { createdOn: at }),
          pipeline(5402, { createdOn: "2026-01-01T11:00:00Z" }),
        ]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([{ build: 5402, result: "successful" }]);
  });

  it("asks which pull request pattern to watch when two qualify", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(
          page([
            pipeline(9401, { selector: { type: "pull-requests", pattern: "main" } }),
            pipeline(9402, { selector: { type: "pull-requests", pattern: "release/*" } }),
          ]),
        );
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("selector-required");
    expect(outcome.output.help).toEqual(
      expect.arrayContaining([
        expect.stringContaining("pull-requests:main"),
        expect.stringContaining("pull-requests:release/*"),
      ]),
    );
  });

  it("watches the pull request pattern named by --selector", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(
          page([
            pipeline(9411, { selector: { type: "pull-requests", pattern: "main" } }),
            pipeline(9412, { selector: { type: "pull-requests", pattern: "release/*" } }),
          ]),
        );
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30, selector: "pull-requests:release/*" });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines).toMatchObject([
      { build: 9412, selector: "pull-requests:release/*" },
    ]);
  });

  it.each([
    ["a commit hash that is not hexadecimal", pipeline(9501, { hash: "not-a-hash" })],
    ["a fractional pull request id", pipeline(9502, { prId: 42.5 })],
    ["a zero build number", pipeline(0)],
    ["a selector without a pattern", pipeline(9503, { selector: { type: "pull-requests" } })],
  ])("stays inconclusive on %s beside a matching success", async (_name, malformed) => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(9500), malformed]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("keeps an ordering conflict on one build from being hidden by a newer success", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(
          page([
            pipeline(9601, { createdOn: "2026-01-01T12:00:00Z" }),
            pipeline(9601, { createdOn: "2026-01-01T10:00:00Z" }),
            pipeline(9602, { createdOn: "2026-01-01T11:00:00Z" }),
          ]),
        );
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("does not report an unrecognized pipeline state as pending", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(5501, { state: "" })]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 15 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("starts a fresh selection when the PR source repository changes", async () => {
    let prCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) {
        prCalls++;
        return response(prPayload({ repo: prCalls === 1 ? "acme/widgets" : "acme/fork" }));
      }
      if (url.pathname === `/2.0/repositories/acme/widgets/commit/${RAW}`)
        return response({ hash: FULL });
      if (url.pathname === `/2.0/repositories/acme/fork/commit/${RAW}`)
        return response({ hash: `${RAW}${"f".repeat(28)}` });
      if (isPipelineRequest(url)) {
        const sha = url.searchParams.get("target.commit.hash");
        return sha === FULL ? response(page([pipeline(5601)])) : response(page([]));
      }
      return undefined;
    });

    const { outcome, progress } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(8);
    expect(outcome.output.reason).toBe("no-matching-pipeline");
    expect(progress.some((line) => line.includes("in acme/fork"))).toBe(true);
  });

  it("keeps an incomplete confirmation scan from ever passing", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response({ pagelen: 100 });
        pipelineCalls++;
        if (pipelineCalls === 2)
          return response(
            page(
              [pipeline(5001, { result: "FAILED" })],
              "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines?page=2",
            ),
          );
        return response(page([pipeline(5000)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
  });

  it("keeps a known run identity when a later snapshot omits its uuid", async () => {
    let pipelineCalls = 0;
    const snapshot = (state: string, uuid: string) => {
      const run = pipeline(6001, state === "IN_PROGRESS" ? { state } : {});
      run.uuid = uuid;
      return run;
    };
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) return response(page([snapshot("IN_PROGRESS", "{uuid-a}")]));
        if (pipelineCalls === 2) return response(page([snapshot("COMPLETED", "")]));
        return response(page([snapshot("COMPLETED", "{uuid-b}")]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("keeps a completed build from reverting to active during confirmation", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page([pipeline(7001, pipelineCalls === 1 ? {} : { state: "IN_PROGRESS" })]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("stays inconclusive when a selected run stops being listed", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(page(pipelineCalls === 1 ? [pipeline(8001, { state: "IN_PROGRESS" })] : []));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines?.[0]).toMatchObject({ build: 8001 });
  });

  it("refuses to resolve the head in the destination when the source repository is unreadable", async () => {
    serve((url) => {
      if (isPrRequest(url)) {
        const pr = prPayload();
        (pr.source as { repository?: unknown }).repository = undefined;
        return response(pr);
      }
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([pipeline(9001)]));
      return undefined;
    });

    await expect(watch({ timeoutSeconds: 30 })).rejects.toThrow("incomplete pull request");
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/2.0/repositories/acme/widgets/commit/"),
      expect.anything(),
    );
  });

  it("never selects a pipeline selector type outside the documented interface", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(page([pipeline(9101, { selector: { type: "tags", pattern: "v1" } })]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.pipelines).toEqual([]);
  });

  it("rejects a selector form outside the documented interface", async () => {
    await expect(
      prCommand(["watch", "42", "--selector", "tags:v1"], ctx),
    ).rejects.toThrow("invalid --selector: tags:v1");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps a newer selected run that a later scan stops listing", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page(
            pipelineCalls === 1
              ? [pipeline(7001, { state: "IN_PROGRESS" })]
              : [pipeline(7000)],
          ),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines?.[0]).toMatchObject({ build: 7001, selector: "default" });
  });

  it("keeps watching the selector it selected when another selector appears", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page(
            pipelineCalls === 1
              ? [pipeline(7101, { state: "IN_PROGRESS" })]
              : [pipeline(7102, { selector: { type: "custom", pattern: "deploy" } })],
          ),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("unconfirmed");
    expect(outcome.output.pipelines?.[0]).toMatchObject({ build: 7101, selector: "default" });
  });

  it("asks for a selector when another selector appears mid-watch", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page(
            pipelineCalls === 1
              ? [pipeline(7151, { state: "IN_PROGRESS" })]
              : [
                  pipeline(7151),
                  pipeline(7152, { selector: { type: "custom", pattern: "deploy" } }),
                ],
          ),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("selector-required");
    expect(outcome.output.help).toEqual(
      expect.arrayContaining([
        expect.stringContaining("custom:deploy"),
        expect.stringContaining("default"),
      ]),
    );
  });

  it("keeps an excluded snapshot of the selected run inconclusive", async () => {
    const mine = pipeline(7201);
    const other = pipeline(7201, { prId: 43 });
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) return response(page([mine, other]));
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("reports ambiguous identity instead of pending while a run is active", async () => {
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url))
        return response(
          page([pipeline(7301, { state: "IN_PROGRESS" }), pipeline(7302, { prId: null })]),
        );
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 30 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("identity-unresolved");
  });

  it("clears a page gap once a later scan reads every page", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response({ pagelen: 100 });
        pipelineCalls++;
        if (pipelineCalls === 2)
          return response(
            page(
              [pipeline(7401)],
              "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines?page=2",
            ),
          );
        return response(page([pipeline(7401)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines?.[0]).toMatchObject({ build: 7401 });
  });

  it("does not choose a selector from a partially read scan", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response({ pagelen: 100 });
        pipelineCalls++;
        if (pipelineCalls === 1)
          return response(
            page(
              [pipeline(7501)],
              "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines?page=2",
            ),
          );
        return response(
          page([
            pipeline(7502),
            pipeline(7503, { selector: { type: "custom", pattern: "deploy" } }),
          ]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("selector-required");
  });

  it("recovers once a scan again lists the selected run", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 2) return response({ pagelen: 100 });
        return response(
          page([pipeline(7601, pipelineCalls === 1 ? { state: "IN_PROGRESS" } : {})]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.output.pipelines?.[0]).toMatchObject({ build: 7601 });
  });

  it("keeps the runs a partially read scan saw from passing", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        if (url.searchParams.get("page") === "2") return response({ pagelen: 100 });
        pipelineCalls++;
        if (pipelineCalls === 1)
          return response(
            page(
              [pipeline(8002, { state: "COMPLETED", result: "FAILED" })],
              "https://api.bitbucket.org/2.0/repositories/acme/widgets/pipelines?page=2",
            ),
          );
        return response(page([pipeline(8001)]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.result).toBe("inconclusive");
  });

  it("does not confirm a result the fresh scan no longer states", async () => {
    const completed = pipeline(8101);
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        if (pipelineCalls === 1) return response(page([completed]));
        return response(page([{ ...completed, state: { name: "COMPLETED" } }]));
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });

  it("keeps a foreign identity seen on an earlier scan", async () => {
    let pipelineCalls = 0;
    serve((url) => {
      if (isPrRequest(url)) return response(prPayload());
      if (url.pathname.includes("/commit/")) return response({ hash: FULL });
      if (isPipelineRequest(url)) {
        pipelineCalls++;
        return response(
          page([pipeline(8201, pipelineCalls === 1 ? { prId: 43 } : {})]),
        );
      }
      return undefined;
    });

    const { outcome } = await watch({ timeoutSeconds: 60 });

    expect(outcome.exitCode).toBe(3);
    expect(outcome.output.reason).toBe("conflicting");
  });
});
