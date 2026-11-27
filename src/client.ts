import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { AxiError } from "axi-sdk-js";
import { loadCredentials, type Credentials } from "./credentials.js";

export type Json = null | boolean | number | string | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

// One multipart/form-data file part: the form field Bitbucket expects (`files`
// for downloads) and the local file whose exact bytes are sent.
export interface FileUpload {
  field: string;
  path: string;
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | undefined>;
  body?: JsonObject;
  files?: FileUpload[];
  signal?: AbortSignal;
  // Only storage downloads may leave api.bitbucket.org; API JSON fails closed.
  followRedirects?: boolean;
}

// An HTTP failure with the status and Retry-After metadata a long-running
// caller needs. The message and suggestions are already redacted.
export class BitbucketHttpError extends AxiError {
  constructor(
    message: string,
    code: string,
    suggestions: string[],
    readonly status: number,
    readonly retryAfterSeconds: number | undefined,
  ) {
    super(message, code, suggestions);
  }
}

const API_ROOT = "https://api.bitbucket.org/2.0/";
const DOWNLOADS_READ_RE = /^repositories\/[^/]+\/[^/]+\/downloads\/[^/]+$/;

export function basicAuthHeader(email: string, token: string): string {
  return `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
}

export interface BitbucketResponse {
  status: number;
  payload: Json;
}

export async function bitbucketRequest(
  path: string,
  options: RequestOptions = {},
): Promise<Json> {
  return (await bitbucketResponse(path, options)).payload;
}

// Same request path, plus the status, for callers that must report success when
// a successful response carries no body at all.
export async function bitbucketResponse(
  path: string,
  options: RequestOptions = {},
): Promise<BitbucketResponse> {
  const { response, creds } = await openRequest(path, options);
  const text = await response.text();
  const payload = parseResponse(text);
  if (!response.ok)
    throw apiError(response.status, payload, creds, response.headers.get("retry-after"));
  return { status: response.status, payload };
}

export interface StoredFile {
  status: number;
  contentType: string;
  size: number;
}

// Reads a stored binary object (a Downloads file) so its bytes, not just its
// HTTP status, can prove it is really there. A Downloads read redirects to
// storage, and fetch drops Authorization on that cross-origin hop, so the API
// token never reaches the storage host.
export async function bitbucketFile(path: string): Promise<StoredFile> {
  const { response, creds } = await openRequest(path, { followRedirects: true });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok) {
    const payload = parseResponse(new TextDecoder().decode(bytes));
    throw apiError(response.status, payload, creds, response.headers.get("retry-after"));
  }
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    size: bytes.length,
  };
}

async function openRequest(
  path: string,
  options: RequestOptions = {},
): Promise<{ response: Response; creds: Credentials }> {
  const creds = loadCredentials();
  if (!creds) {
    throw new AxiError(
      "Bitbucket authentication is not configured",
      "AUTH_ERROR",
      ["Run `bitbucket-axi config set` in a terminal"],
    );
  }

  const normalized = normalizePath(path);
  const url = new URL(normalized, API_ROOT);
  if (url.origin !== "https://api.bitbucket.org") {
    throw new AxiError("API requests must stay on https://api.bitbucket.org", "VALIDATION_ERROR", [
      "Use a path such as `/repositories/{workspace}/{repo}`",
    ]);
  }
  // A Downloads read answers 302 to storage; every other API request fails
  // closed rather than re-sending the token somewhere else. The query is not
  // part of the read's identity, so only the resolved path is matched.
  const followRedirects =
    options.followRedirects ??
    (DOWNLOADS_READ_RE.test(url.pathname.replace(/^\/2\.0\//, "")) &&
      ["GET", "HEAD"].includes((options.method ?? "GET").toUpperCase()));
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  const multipart = options.files?.length ? buildMultipart(options.files) : undefined;

  let response: Response;
  try {
    response = await globalThis.fetch(url, {
      method: options.method ?? "GET",
      headers: {
        Accept: "application/json",
        Authorization: basicAuthHeader(creds.email, creds.token),
        // fetch derives the multipart boundary, so only JSON sets Content-Type.
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(multipart
        ? { body: multipart }
        : options.body
          ? { body: JSON.stringify(options.body) }
          : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      redirect: followRedirects ? "follow" : "error",
    });
  } catch {
    if (options.signal?.aborted) {
      throw new AxiError("Bitbucket request was cancelled", "NETWORK_ERROR", [
        "The caller stopped the watch or reached its deadline",
      ]);
    }
    throw new AxiError("Could not reach Bitbucket Cloud", "NETWORK_ERROR", [
      "Check network access to api.bitbucket.org and retry",
    ]);
  }

  return { response, creds };
}

// Builds the multipart body from local files. Bytes are sent unchanged (no
// re-encoding), and only the base name travels as the part filename so a local
// path never leaks into the request.
function buildMultipart(files: FileUpload[]): FormData {
  const form = new FormData();
  for (const file of files) {
    const name = basename(file.path);
    if (!name || /[\r\n]/.test(name))
      throw new AxiError(`invalid upload filename: ${file.path}`, "VALIDATION_ERROR", [
        "Pass a file path whose base name has no line breaks",
      ]);
    let bytes: Buffer;
    try {
      bytes = readFileSync(file.path);
    } catch {
      throw new AxiError(`cannot read upload file: ${file.path}`, "VALIDATION_ERROR", [
        "--file takes <form-field>=<local path>; check the path is readable",
      ]);
    }
    form.append(file.field, new Blob([new Uint8Array(bytes)]), name);
  }
  return form;
}

// Validates an email/token pair against Bitbucket before it is stored. Uses the
// current-user emails endpoint so a single call proves the token authenticates
// AND the email belongs to that token's account. Never persists on failure and
// never leaks the token, the Authorization header, or a stack trace.
export async function validateCredentials(email: string, token: string): Promise<void> {
  let response: Response;
  try {
    response = await globalThis.fetch(`${API_ROOT}user/emails`, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: basicAuthHeader(email, token) },
    });
  } catch {
    throw new AxiError("Could not reach Bitbucket to verify the credentials", "NETWORK_ERROR", [
      "Check network access to api.bitbucket.org and retry `bitbucket-axi config set`",
    ]);
  }

  if (response.status === 401) {
    throw new AxiError("Bitbucket rejected the email or API token", "AUTH_ERROR", [
      "Use your Atlassian account email (not your Bitbucket username)",
      "Create a Bitbucket API token for the same account and retry",
    ]);
  }
  if (response.status === 403) {
    throw new AxiError("The API token lacks the scope to verify your identity", "PERMISSION_ERROR", [
      "Recreate the API token with the `read:user:bitbucket` (or `email`) scope",
      "Retry `bitbucket-axi config set`",
    ]);
  }
  if (!response.ok) {
    throw new AxiError(`Bitbucket credential verification failed (${response.status})`, "API_ERROR", [
      "Retry `bitbucket-axi config set`",
    ]);
  }

  const emails = extractEmails(parseResponse(await response.text()));
  if (!emails.includes(email.toLowerCase())) {
    throw new AxiError("The email does not belong to this API token's account", "AUTH_ERROR", [
      "Use the Atlassian account email that owns the API token",
      "Retry `bitbucket-axi config set`",
    ]);
  }
}

function extractEmails(payload: Json): string[] {
  if (isObject(payload) && Array.isArray(payload["values"])) {
    return payload["values"]
      .filter((item): item is JsonObject => isObject(item) && typeof item["email"] === "string")
      .map((item) => String(item["email"]).toLowerCase());
  }
  return [];
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed || trimmed.includes("://")) {
    throw new AxiError("API path must be relative to Bitbucket Cloud API v2.0", "VALIDATION_ERROR", [
      "Use a path such as `/repositories/{workspace}/{repo}`",
    ]);
  }
  return trimmed.replace(/^\/+/, "").replace(/^2\.0\//, "");
}

function parseResponse(text: string): Json {
  if (!text) return null;
  try {
    return JSON.parse(text) as Json;
  } catch {
    return text;
  }
}

function apiError(
  status: number,
  payload: Json,
  creds: Credentials,
  retryAfter: string | null,
): BitbucketHttpError {
  const detail = apiErrorDetail(payload, creds);
  const withDetail = (message: string) => detail ? `${message}: ${detail}` : message;
  const retryAfterSeconds = parseRetryAfter(retryAfter);
  if (status === 401) {
    return new BitbucketHttpError(withDetail("Bitbucket authentication failed"), "AUTH_ERROR", [
      "The stored API token was rejected; run `bitbucket-axi config set` to update it",
    ], status, retryAfterSeconds);
  }
  if (status === 403) {
    return new BitbucketHttpError(withDetail("Bitbucket denied this operation"), "PERMISSION_ERROR", [
      detail
        ? "Check the API token scope and the authenticated account's permission for this resource"
        : "Grant the API token the repository, pull request, or pipeline scope this command needs",
    ], status, retryAfterSeconds);
  }
  if (status === 404) {
    return new BitbucketHttpError(withDetail("Bitbucket resource not found"), "NOT_FOUND", [
      "Check the repository selector and resource identifier",
    ], status, retryAfterSeconds);
  }
  if (status === 429) {
    return new BitbucketHttpError(withDetail("Bitbucket rate limit exceeded"), "RATE_LIMIT", [
      "Wait for the Retry-After interval, then retry",
    ], status, retryAfterSeconds);
  }

  return new BitbucketHttpError(
    `Bitbucket API request failed (${status})${detail ? `: ${detail}` : ""}`,
    "API_ERROR",
    [],
    status,
    retryAfterSeconds,
  );
}

// Bitbucket sends Retry-After as seconds; an HTTP date is accepted as well.
function parseRetryAfter(value: string | null): number | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - Date.now()) / 1000));
}

function apiErrorDetail(payload: Json, creds: Credentials): string {
  const error = isObject(payload) && isObject(payload["error"]) ? payload["error"] : undefined;
  const rawDetail = typeof error?.["detail"] === "string"
    ? error["detail"]
    : typeof error?.["message"] === "string"
      ? error["message"]
      : "";
  return redact(rawDetail, creds);
}

function redact(message: string, creds: Credentials): string {
  let result = message.replace(/[\r\n\t]+/g, " ").slice(0, 300);
  for (const secret of [creds.email, creds.token]) {
    if (secret) result = result.replaceAll(secret, "[redacted]");
  }
  return result;
}

export function isObject(value: Json | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
