import { randomUUID } from "node:crypto";
import { isBinaryResult } from "../context.ts";
import { failure, type CoreCode } from "../errors.ts";
import type { RunResult } from "../runner.ts";
import { tooDeepAnswer } from "./deepAnswer.ts";

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  /** Further `set-cookie` values, each sent as a header of its own after any `set-cookie` in `headers`. */
  cookies?: string[];
  body: Uint8Array | string;
}

export interface ResponseMeta {
  runId?: string;
  requestId?: string;
  retryable?: boolean;
  retryAfterSeconds?: number;
}

const DEFAULT_RETRY_AFTER_SECONDS = 1;

function retryAfterSecondsOf(meta: ResponseMeta): number {
  const seconds = meta.retryAfterSeconds;
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0
    ? seconds
    : DEFAULT_RETRY_AFTER_SECONDS;
}

export function buildResponse(
  status: number,
  body: unknown,
  meta: ResponseMeta = {},
  extraInline: readonly string[] = [],
  extraHeaders: Record<string, string> = {},
): HttpResponse {
  const added = Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v]));
  const headers: Record<string, string> = {
    ...added,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
  if (meta.runId !== undefined) headers["x-kestrel-run-id"] = meta.runId;
  if (meta.requestId !== undefined) headers["x-request-id"] = meta.requestId;
  if (meta.retryable === true && (status === 429 || status === 503))
    headers["retry-after"] = String(retryAfterSecondsOf(meta));
  if (isBinaryResult(body)) {
    const own = Object.fromEntries(Object.entries(body.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const ownCaching = own["cache-control"]?.trim();
    return {
      status,
      headers: {
        ...own,
        ...headers,
        ...(ownCaching === undefined || ownCaching === "" ? {} : { "cache-control": ownCaching }),
        "content-type": body.contentType,
        "content-length": String(body.data.byteLength),
        "content-disposition": disposition(body.contentType, body.filename, extraInline),
        "content-security-policy": "default-src 'none'; sandbox",
      },
      body: body.data,
    };
  }
  return {
    status,
    headers: { ...headers, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body ?? null),
  };
}

function errorBody(result: RunResult): Record<string, unknown> {
  const body: Record<string, unknown> = {
    error: result.error,
    code: result.code,
    retryable: result.retryable,
    runId: result.runId,
  };
  if (result.step !== undefined) body.step = result.step;
  if (result.details !== undefined) body.details = result.details;
  return body;
}

function metaOf(result: RunResult): ResponseMeta {
  const meta: ResponseMeta = { runId: result.runId };
  if (result.requestId !== undefined) meta.requestId = result.requestId;
  if (result.retryable !== undefined) meta.retryable = result.retryable;
  const retryAfterSeconds = result.details?.retryAfterSeconds;
  if (typeof retryAfterSeconds === "number") meta.retryAfterSeconds = retryAfterSeconds;
  return meta;
}

/** The part of a request that decides whether a 200 answer is replaced by a 304. */
export interface ConditionalRequest {
  method: string;
  ifNoneMatch?: string | undefined;
}

const ENTITY_TAG = /(?:W\/)?"[^"]*"/g;
const OPAQUE_TAG = /^(?:W\/)?("[^"]*")$/;

function ifNoneMatchHolds(header: string, etag: string): boolean {
  if (header.trim() === "*") return true;
  const current = OPAQUE_TAG.exec(etag.trim())?.[1];
  if (current === undefined) return false;
  return (header.match(ENTITY_TAG) ?? []).some((tag) => OPAQUE_TAG.exec(tag)?.[1] === current);
}

const REPRESENTATION_HEADERS = ["content-length", "content-type", "content-disposition"];

function notModified(response: HttpResponse, request: ConditionalRequest): HttpResponse {
  const etag = response.headers.etag;
  if (
    response.status !== 200 ||
    etag === undefined ||
    request.ifNoneMatch === undefined ||
    (request.method !== "GET" && request.method !== "HEAD")
  )
    return response;
  if (!ifNoneMatchHolds(request.ifNoneMatch, etag)) return response;
  return {
    ...response,
    status: 304,
    headers: Object.fromEntries(
      Object.entries(response.headers).filter(([name]) => !REPRESENTATION_HEADERS.includes(name)),
    ),
    body: "",
  };
}

/**
 * The HTTP answer of a finished run. With `request`, a GET or HEAD answer of status 200 that carries an
 * `ETag` becomes an empty 304 with the same ETag and cache headers when the request's `If-None-Match`
 * matches by weak comparison; every other answer is returned unchanged.
 */
export function responseForRun(
  result: RunResult,
  extraInline: readonly string[] = [],
  request?: ConditionalRequest,
): HttpResponse {
  const built =
    result.status >= 400
      ? buildResponse(result.status, errorBody(result), metaOf(result), extraInline, result.headers)
      : writtenAnswer(result, extraInline);
  const response = request === undefined ? built : notModified(built, request);
  return result.cookies === undefined || result.cookies.length === 0
    ? response
    : { ...response, cookies: result.cookies };
}

/** {@link responseForRun} with the reason for the log when a run that succeeded is answered with 500. */
export function answerForRun(
  result: RunResult,
  extraInline?: readonly string[],
  request?: ConditionalRequest,
): { response: HttpResponse; reason?: string } {
  const response = responseForRun(result, extraInline, request);
  return response.status >= 500 && result.status < 400
    ? { response, reason: "the answer nests too deep for JSON" }
    : { response };
}

function writtenAnswer(result: RunResult, extraInline: readonly string[]): HttpResponse {
  try {
    return buildResponse(result.status, result.result, metaOf(result), extraInline, result.headers);
  } catch (thrown) {
    const refusal = thrown instanceof RangeError ? tooDeepAnswer(result.result) : undefined;
    if (refusal === undefined) throw thrown;
    return edgeResponse(500, refusal.error, result.runId, result.requestId, refusal.details);
  }
}

const EDGE_CODE_BY_STATUS: Readonly<Record<number, CoreCode>> = {
  400: "VALIDATION",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  408: "TRANSIENT",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED",
  500: "INTERNAL",
  503: "TRANSIENT",
};

/** The one shape for errors raised before a pipeline runs (unknown route, unreadable body). */
export function errorResponse(
  status: number,
  error: string,
  requestId?: string,
  details?: Record<string, unknown>,
): HttpResponse {
  return edgeResponse(status, error, randomUUID(), requestId, details);
}

/** The 500 answer to a request whose handling threw; the server log names the cause under the same run id. */
export function crashResponse(requestId: string | undefined): HttpResponse {
  const runId = randomUUID();
  return edgeResponse(500, `cause unknown; search the server log for ${runId}`, runId, requestId);
}

function edgeResponse(
  status: number,
  error: string,
  runId: string,
  requestId: string | undefined,
  details?: Record<string, unknown>,
): HttpResponse {
  const { code, retryable } = failure(EDGE_CODE_BY_STATUS[status] ?? "INTERNAL", error);
  const result: RunResult = {
    runId,
    status,
    error,
    code,
    retryable,
    ...(requestId === undefined ? {} : { requestId }),
    ...(details === undefined ? {} : { details }),
  };
  return buildResponse(status, errorBody(result), metaOf(result));
}

const INLINE_SAFE = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
]);

/** RFC 6266: a quoted ASCII fallback, plus filename* only when the name is not printable ASCII. */
export function disposition(
  contentType: string,
  filename: string | undefined,
  extraInline: readonly string[] = [],
): string {
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  const mode = INLINE_SAFE.has(mediaType) || extraInline.includes(mediaType) ? "inline" : "attachment";
  if (filename === undefined) return mode;
  const ascii = `${mode}; filename="${filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "\\$&")}"`;
  if (/^[\x20-\x7e]*$/.test(filename)) return ascii;
  const encoded = encodeURIComponent(filename).replace(
    /['()!*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${ascii}; filename*=UTF-8''${encoded}`;
}
