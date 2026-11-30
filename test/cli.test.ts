import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, TOP_HELP } from "../src/cli.js";

// Credentials are mocked so the home view and command routing never touch the
// real OS keychain.
vi.mock("../src/credentials.js", () => ({
  loadCredentials: vi.fn(),
  saveCredentials: vi.fn(),
  clearCredentials: vi.fn(),
  isValidEmail: vi.fn(),
}));
import { loadCredentials } from "../src/credentials.js";
const mockedLoad = vi.mocked(loadCredentials);
const REPO_ARGS = ["-R", "acme/widgets"];
const COMMENTS_URL = "https://api.bitbucket.org/2.0/repositories/acme/widgets/pullrequests/42/comments";
const TEST_CREDENTIALS = { email: "agent@example.com", token: "test-token" };

describe("CLI", () => {
  const fetchMock = vi.fn<typeof fetch>();
  let output = "";
  const stdout = { write: (chunk: string) => { output += chunk; } };

  beforeEach(() => {
    output = "";
    process.exitCode = undefined;
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
    mockedLoad.mockReset();
    mockedLoad.mockReturnValue(null);
  });

  afterEach(() => {
    process.exitCode = undefined;
    vi.unstubAllGlobals();
  });

  it("shows concise top-level help", async () => {
    await main({ argv: ["--help"], stdout });
    expect(output).toBe(TOP_HELP);
    expect(output).toContain("commands[6]");
    expect(output).toContain("config set|status|clear");
  });

  it("documents body files and exact description verification", async () => {
    await main({ argv: ["pr", "--help"], stdout });
    expect(output).toContain("--body-file <path>");
    expect(output).toContain("read back and must exactly equal");
    expect(output).toContain("list, view <id>, comments <id>, reply <id>, create, watch <id>");
    expect(output).toContain("pr watch 42 --selector default --interval 10 --timeout 1800");
    expect(output).toContain("0 passed, 1 failed/error/stopped/expired/unknown, 3 inconclusive");
    expect(output).toContain("8 still active");
    expect(output).toContain("130 interrupted");

    output = "";
    await main({ argv: ["api", "--help"], stdout });
    expect(output).toContain("--body-file <path>");
    expect(output).toContain("read back for exact equality");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [["api", "/repositories/{workspace}/{repo}/pullrequests/42"], "/pullrequests/42"],
    [["api", "GET", "/repositories/{workspace}/{repo}/pullrequests/42"], "/pullrequests/42"],
    [["pr", "list", "--state", "merged", "--limit", "5"], "/pullrequests"],
    [["pr", "view", "42"], "/pullrequests/42"],
    [["pipeline", "list", "--status", "completed"], "/pipelines"],
    [["pipeline", "view", "{1234abcd}"], "/pipelines/%7B1234abcd%7D"],
  ])("reads complete JSON through %j", async (argv, endpoint) => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    const longText = "字\n\"".repeat(900);
    const raw = { description: longText, values: [{ text: longText }], size: 17, next: "opaque", extra: false };
    fetchMock.mockResolvedValueOnce(Response.json(raw));
    await main({ argv: [...argv, "--json", ...REPO_ARGS], stdout });
    expect(JSON.parse(output)).toEqual(raw);
    expect(process.exitCode).toBeUndefined();
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.pathname).toBe(`/2.0/repositories/acme/widgets${endpoint}`);
    if (argv[0] === "pr" && argv[1] === "list") {
      expect(url.searchParams.get("state")).toBe("MERGED");
      expect(url.searchParams.get("pagelen")).toBe("5");
    }
    if (argv[0] === "pipeline" && argv[1] === "list") {
      expect(url.searchParams.get("status")).toBe("COMPLETED");
    }
  });

  it("preserves raw comment records across absolute and relative cursor links", async () => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    const parent = {
      id: 19,
      user: { uuid: "{reviewer}", display_name: "Reviewer" },
      created_on: "2026-05-01T00:00:00Z",
      updated_on: "2026-05-02T00:00:00Z",
      deleted: false,
      content: { raw: "Review 文\n".repeat(500) },
      inline: { path: "src/cli.ts", from: null, to: 10 },
    };
    const reply = { id: 23, parent: { id: 19 }, deleted: true, content: null };
    fetchMock
      .mockResolvedValueOnce(Response.json({ values: [parent], next: `${COMMENTS_URL}?cursor=a%2Bb&filter=one&filter=two` }))
      .mockResolvedValueOnce(Response.json({ values: [], next: "?cursor=last" }))
      .mockResolvedValueOnce(Response.json({ values: [reply] }));
    await main({ argv: ["pr", "comments", "42", "--json", ...REPO_ARGS], stdout });
    expect(JSON.parse(output)).toEqual([parent, reply]);
    expect(process.exitCode).toBeUndefined();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      COMMENTS_URL,
      `${COMMENTS_URL}?cursor=a%2Bb&filter=one&filter=two`,
      `${COMMENTS_URL}?cursor=last`,
    ]);
  });

  it("returns an empty JSON array for a PR with no comments", async () => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    fetchMock.mockResolvedValueOnce(Response.json({ values: [], next: null }));
    await main({ argv: ["pr", "comments", "42", "--json", ...REPO_ARGS], stdout });
    expect(output).toBe("[]\n");
    expect(process.exitCode).toBeUndefined();
  });

  it.each([401, 403, 404, 429, 500])("reports HTTP %i without printing partial comments", async (status) => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    fetchMock
      .mockResolvedValueOnce(Response.json({ values: [{ id: 19 }], next: "?cursor=next" }))
      .mockResolvedValueOnce(Response.json({ error: { message: "page unavailable" } }, { status }));
    await main({ argv: ["pr", "comments", "42", "--json", ...REPO_ARGS], stdout });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output)).toMatchObject({ http_status: status, error: expect.stringContaining("page unavailable") });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ values: [], next: "https://example.com/2.0/comments?cursor=next" }, "outside this comment list"],
    [{ values: [], next: COMMENTS_URL.replace("/42/", "/43/") }, "outside this comment list"],
    [{ values: [], next: COMMENTS_URL }, "repeated comment pagination link"],
    [{ values: {} }, "without a values array"],
  ])("fails on unsafe, repeated, or malformed pagination data %j", async (page, error) => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    fetchMock.mockResolvedValueOnce(Response.json(page));
    await main({ argv: ["pr", "comments", "42", "--json", ...REPO_ARGS], stdout });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output)).toMatchObject({ code: "API_ERROR", error: expect.stringContaining(error) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("prints JSON null for an empty raw API response", async () => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await main({ argv: ["api", "HEAD", "/user", "--json", ...REPO_ARGS], stdout });
    expect(output).toBe("null\n");
    expect(process.exitCode).toBeUndefined();
  });

  it("reports an HTTP error in raw API JSON mode", async () => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: "forbidden" } }, { status: 403 }));
    await main({ argv: ["api", "GET", "/user", "--json", ...REPO_ARGS], stdout });
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(output)).toMatchObject({ code: "PERMISSION_ERROR", http_status: 403 });
  });

  it.each([201, 404])("posts exact UTF-8 with numeric parent linkage and handles HTTP %i", async (status) => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    const directory = mkdtempSync(join(tmpdir(), "bitbucket-axi-reply-"));
    try {
      const file = join(directory, "reply body.md");
      const raw = "\uFEFF  字 😀 \"quotes\" and `code`\r\n\n\t\n";
      writeFileSync(file, raw, "utf8");
      fetchMock.mockResolvedValueOnce(Response.json({ id: 23, parent: { id: 19 } }, { status }));
      await main({ argv: ["pr", "reply", "42", "--parent", "19", "--body-file", file, ...REPO_ARGS], stdout });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(String(url)).toBe(COMMENTS_URL);
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ parent: { id: 19 }, content: { raw } });
      expect(process.exitCode).toBe(status === 201 ? undefined : 1);
      expect(output).toContain(status === 201 ? "comment:" : "NOT_FOUND");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    [["--body-file", "unused.md"], "--parent is required"],
    [["--parent", "19"], "--body-file is required"],
    [["--parent", "9007199254740993", "--body-file", "unused.md"], "parent comment id must be a positive integer"],
  ])("rejects invalid reply input %j before calling Bitbucket", async (flags, error) => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    await main({ argv: ["pr", "reply", "42", ...flags, ...REPO_ARGS], stdout });
    expect(process.exitCode).toBe(2);
    expect(output).toContain(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects missing or invalid UTF-8 reply files before calling Bitbucket", async () => {
    mockedLoad.mockReturnValue(TEST_CREDENTIALS);
    const directory = mkdtempSync(join(tmpdir(), "bitbucket-axi-reply-"));
    try {
      const file = join(directory, "reply.md");
      const argv = ["pr", "reply", "42", "--parent", "19", "--body-file", file, ...REPO_ARGS];
      await main({ argv, stdout });
      expect(process.exitCode).toBe(2);
      expect(output).toContain("cannot read --body-file");

      output = "";
      process.exitCode = undefined;
      writeFileSync(file, Buffer.from([0xff]));
      await main({ argv, stdout });
      expect(process.exitCode).toBe(2);
      expect(output).toContain("--body-file is not valid UTF-8");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("prints the package version", async () => {
    await main({ argv: ["--version"], stdout });
    expect(output).toBe("0.1.0\n");
  });

  it("rejects unknown arguments before the network", async () => {
    mockedLoad.mockReturnValue({ email: "agent@example.com", token: "test-token" });
    await main({ argv: ["pr", "list", "--stat", "open", "-R", "acme/widgets"], stdout });
    expect(process.exitCode).toBe(2);
    expect(output).toContain("unknown flag --stat");
    expect(output).toContain("Valid flags:");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("formats invalid repository selectors without a stack trace", async () => {
    mockedLoad.mockReturnValue({ email: "agent@example.com", token: "test-token" });
    await main({ argv: ["repo", "view", "-R", "invalid"], stdout });
    expect(process.exitCode).toBe(2);
    expect(output).toContain("invalid repository: invalid");
    expect(output).not.toContain("AxiError");
    expect(output).not.toContain("at parseRepo");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders a no-argument home view without credentials", async () => {
    mockedLoad.mockReturnValue(null);
    await main({ argv: [], stdout });
    expect(output).toContain("bin:");
    expect(output).toContain("description:");
    expect(output).toMatch(/repository: (not detected|[^\n]+)/);
    expect(output).toContain("config set` in a terminal");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows config command help without credentials or repository context", async () => {
    mockedLoad.mockReturnValue(null);
    await main({ argv: ["config", "--help"], stdout });
    expect(output).toContain("bitbucket-axi config <subcommand>");
    expect(output).toContain("bitbucket-axi config set\n");
    expect(output).toContain("token-producing-command");
    expect(output).toContain("--token-stdin");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports config status without credentials", async () => {
    mockedLoad.mockReturnValue(null);
    await main({ argv: ["config", "status"], stdout });
    expect(process.exitCode).toBeUndefined();
    expect(output).toContain("ready: false");
    expect(output).toContain("config set` in a terminal");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses non-interactive config setup with structured guidance", async () => {
    await main({ argv: ["config", "set"], stdout });
    expect(process.exitCode).toBe(2);
    expect(output).toContain("interactive setup requires a terminal");
    expect(output).toContain("--token-stdin");
    expect(output).not.toContain("API token:");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown config subcommand", async () => {
    mockedLoad.mockReturnValue(null);
    await main({ argv: ["config", "bogus"], stdout });
    expect(process.exitCode).toBe(2);
    expect(output).toContain("unknown config subcommand: bogus");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown flag on a config subcommand", async () => {
    mockedLoad.mockReturnValue(null);
    await main({ argv: ["config", "status", "--bogus"], stdout });
    expect(process.exitCode).toBe(2);
    expect(output).toContain("unknown flag --bogus");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows credential-helper help without reading stdin or credentials", async () => {
    mockedLoad.mockReturnValue(null);
    await main({ argv: ["credential-helper", "--help"], stdout });
    expect(output).toContain("Git credential helper");
    expect(output).toContain("credential.helper");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a missing git subcommand under config", async () => {
    mockedLoad.mockReturnValue(null);
    await main({ argv: ["config", "git"], stdout });
    expect(process.exitCode).toBe(2);
    expect(output).toContain("config git subcommand is required");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
