import { AxiError } from "axi-sdk-js";
import { boolFlag, parseArgs, positiveInt, stringFlag } from "../args.js";
import { bitbucketRequest, type Json, type JsonObject } from "../client.js";
import type { RepoContext } from "../context.js";
import {
  assertPrDescriptionReadback,
  readPrBodyFile,
  validatePrDescription,
} from "../pr-body.js";
import { actor, branch, boundedInt, compact, exactPositionals, jsonArray, nestedText, noPositionals, number, object, parseFields, positiveId, prListRow, repoHint, repoPath, requiredFlag, requireRepo, subcommandError, text, truncate } from "./utils.js";
import { watchPullRequest } from "./pr-watch.js";

export const PR_HELP = `usage: bitbucket-axi pr <subcommand> [flags]
subcommands[4]:
  list, view <id>, create, watch <id>
flags{list}:
  --state <open|merged|declined|superseded|all> (default open), --limit <1-100> (default 30), --fields <source,destination,created,url,draft,comments>, -R/--repo <workspace/repo>
flags{view}:
  --full, -R/--repo <workspace/repo>
flags{create}:
  --title <text>, --source <branch>, --destination <branch>, --body <text> | --body-file <path>, --close-source, -R/--repo <workspace/repo>
flags{watch}:
  --interval <seconds 1-300> (default 10), --timeout <seconds 1-86400> (default 1800), --selector <default|branch:<pattern>|custom:<pattern>|pull-requests:<pattern>>, -R/--repo <workspace/repo>
notes[4]:
  --body and --body-file are mutually exclusive. The file is read as UTF-8, with its Markdown and trailing newline unchanged.
  --body is checked before it is sent: every Downloads image it references must exist under its exact URL name.
  The saved description is read back and must exactly equal the input; serialized {description: ...} envelopes are rejected before sending.
  watch follows the pull request head and reports one native pipeline for it, printing the selected build with its selector; when several selectors qualify it lists them and asks for --selector instead of guessing; a failed or stopped run is reread and relisted before a verdict. Progress goes to stderr; the final result goes to stdout. Exit codes: 0 passed, 1 failed/error/stopped/expired/unknown, 3 inconclusive (PR closed, unidentified target, several selectors, unconfirmed or conflicting result), 8 still active, no matching pipeline, or rate limited at the deadline, 130 interrupted.
examples[4]:
  bitbucket-axi pr list --state open
  bitbucket-axi pr view 42 --full
  bitbucket-axi pr create --title "Fix auth" --source fix/auth --destination main
  bitbucket-axi pr watch 42 --selector default --interval 10 --timeout 1800
`;

const PR_LIST_FIELDS = new Set(["source", "destination", "created", "url", "draft", "comments"]);

export async function prCommand(args: string[], ctx?: RepoContext): Promise<Record<string, Json>> {
  const subcommand = args[0];
  if (!subcommand) throw subcommandError("pr", ["list", "view", "create", "watch"]);
  if (subcommand === "list") return prList(args.slice(1), requireRepo(ctx));
  if (subcommand === "view") return prView(args.slice(1), requireRepo(ctx));
  if (subcommand === "create") return prCreate(args.slice(1), requireRepo(ctx));
  if (subcommand === "watch") return prWatch(args.slice(1), requireRepo(ctx));
  throw subcommandError("pr", ["list", "view", "create", "watch"], subcommand);
}

async function prWatch(args: string[], ctx: RepoContext): Promise<Record<string, Json>> {
  const parsed = parseArgs(
    args,
    [{ name: "--interval" }, { name: "--timeout" }, { name: "--selector" }],
    "bitbucket-axi pr watch",
  );
  exactPositionals(parsed, 1, "bitbucket-axi pr watch <id>");
  const id = positiveId(parsed.positionals[0]!, "pull request id");
  const interval = boundedInt(stringFlag(parsed, "--interval"), "--interval", 1, 300, 10);
  const timeout = boundedInt(stringFlag(parsed, "--timeout"), "--timeout", 1, 86400, 1800);
  const selector = stringFlag(parsed, "--selector");
  if (
    selector !== undefined &&
    selector !== "default" &&
    !/^(?:branch|custom|pull-requests):.+$/.test(selector)
  )
    throw new AxiError(`invalid --selector: ${selector}`, "VALIDATION_ERROR", [
      "Use default, branch:<pattern>, custom:<pattern>, or pull-requests:<pattern>",
    ]);
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  try {
    const outcome = await watchPullRequest(ctx, id, {
      intervalSeconds: interval,
      timeoutSeconds: timeout,
      selector,
      signal: controller.signal,
    });
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
    return outcome.output;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

async function prList(args: string[], ctx: RepoContext): Promise<Record<string, Json>> {
  const parsed = parseArgs(
    args,
    [
      { name: "--state" },
      { name: "--limit" },
      { name: "--fields" },
    ],
    "bitbucket-axi pr list",
  );
  noPositionals(parsed, "bitbucket-axi pr list");
  const state = (stringFlag(parsed, "--state") ?? "open").toLowerCase();
  if (!["open", "merged", "declined", "superseded", "all"].includes(state))
    throw new AxiError(`invalid --state: ${state}`, "VALIDATION_ERROR", [
      "Use open, merged, declined, superseded, or all",
    ]);
  const limit = positiveInt(stringFlag(parsed, "--limit"), "--limit", 30);
  const extras = parseFields(stringFlag(parsed, "--fields"), PR_LIST_FIELDS, "pr list");
  const payload = object(
    await bitbucketRequest(`${repoPath(ctx)}/pullrequests`, {
      query: {
        pagelen: limit,
        sort: "-updated_on",
        state: state === "all" ? undefined : state.toUpperCase(),
      },
    }),
  );
  const values = jsonArray(payload["values"]);
  const rows = values.map((value) => prListRow(object(value), extras));
  const description = state === "all" ? "pull requests" : `${state} pull requests`;
  return {
    count: rows.length === 0
      ? `0 ${description} found in ${ctx.nwo}`
      : `${rows.length} of ${number(payload, "size") ?? rows.length} total`,
    pull_requests: rows,
    help: rows.length === 0
      ? [`Run \`bitbucket-axi pr create --title "<title>" --source <branch>${repoHint(ctx)}\``]
      : [`Run \`bitbucket-axi pr view <id>${repoHint(ctx)}\``],
  };
}

async function prView(args: string[], ctx: RepoContext): Promise<Record<string, Json>> {
  const parsed = parseArgs(args, [{ name: "--full", boolean: true }], "bitbucket-axi pr view");
  exactPositionals(parsed, 1, "bitbucket-axi pr view <id>");
  const id = positiveId(parsed.positionals[0]!, "pull request id");
  const raw = object(await bitbucketRequest(`${repoPath(ctx)}/pullrequests/${id}`));
  const description = text(raw, "description");
  const truncated = !boolFlag(parsed, "--full") && description.length > 700;
  return {
    pull_request: compact({
      id: number(raw, "id") ?? id,
      title: text(raw, "title"),
      state: text(raw, "state").toLowerCase(),
      author: actor(raw["author"]),
      source: branch(raw, "source"),
      destination: branch(raw, "destination"),
      draft: raw["draft"] === true ? "yes" : "no",
      comments: number(raw, "comment_count") ?? 0,
      created: text(raw, "created_on"),
      updated: text(raw, "updated_on"),
      url: nestedText(raw, "links", "html", "href"),
      description: truncated ? truncate(description, 700) : description || "none",
    }),
    ...(truncated ? { help: [`Run \`bitbucket-axi pr view ${id} --full${repoHint(ctx)}\``] } : {}),
  };
}

async function prCreate(args: string[], ctx: RepoContext): Promise<Record<string, Json>> {
  const parsed = parseArgs(
    args,
    [
      { name: "--title" },
      { name: "--source" },
      { name: "--destination" },
      { name: "--body" },
      { name: "--body-file" },
      { name: "--close-source", boolean: true },
    ],
    "bitbucket-axi pr create",
  );
  noPositionals(parsed, "bitbucket-axi pr create");
  const title = requiredFlag(parsed, "--title");
  const source = requiredFlag(parsed, "--source");
  const destination = stringFlag(parsed, "--destination");
  const bodyText = stringFlag(parsed, "--body");
  const bodyFile = stringFlag(parsed, "--body-file");
  if (bodyText !== undefined && bodyFile !== undefined) {
    throw new AxiError("--body and --body-file cannot be combined", "VALIDATION_ERROR", [
      "Choose --body for an inline value or --body-file for a UTF-8 Markdown file",
      "The description was not sent",
    ]);
  }
  const intendedDescription = bodyFile !== undefined
    ? readPrBodyFile(bodyFile)
    : bodyText;
  const description = intendedDescription === undefined
    ? undefined
    : await validatePrDescription(intendedDescription);
  const body: JsonObject = {
    title,
    source: { branch: { name: source } },
    ...(destination ? { destination: { branch: { name: destination } } } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(boolFlag(parsed, "--close-source") ? { close_source_branch: true } : {}),
  };
  const raw = object(await bitbucketRequest(`${repoPath(ctx)}/pullrequests`, { method: "POST", body }));
  const id = number(raw, "id");
  if (description !== undefined) {
    if (id === undefined) {
      throw new AxiError(
        "Bitbucket created the pull request but did not return its id",
        "API_ERROR",
        [
          "The description write succeeded; inspect the repository before retrying",
          "The saved description could not be verified, so no retry or rollback was attempted",
        ],
      );
    }
    await assertPrDescriptionReadback(`${repoPath(ctx)}/pullrequests/${id}`, description);
  }
  return {
    pull_request: compact({
      id,
      title: text(raw, "title") || title,
      state: text(raw, "state").toLowerCase() || "open",
      source: branch(raw, "source") || source,
      destination: branch(raw, "destination") || destination || "default branch",
      url: nestedText(raw, "links", "html", "href"),
    }),
    ...(id !== undefined ? { help: [`Run \`bitbucket-axi pr view ${id}${repoHint(ctx)}\``] } : {}),
  };
}
