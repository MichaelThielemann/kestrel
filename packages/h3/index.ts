import { randomUUID } from "node:crypto";
import {
  appendResponseHeader,
  eventHandler,
  getRequestHeaders,
  getRequestURL,
  readRawBody,
  setResponseHeaders,
  setResponseStatus,
  type EventHandler,
  type H3Event,
} from "h3";
import {
  clientIpResolver,
  createBodyBudget,
  handleHttp,
  logHttpCrash,
  logHttpLine,
  readRequestBody,
  requestIdOf,
  type BodyLease,
  type ClientIpOptions,
  type HttpHandled,
  type MultipartLimits,
  type HttpResponse,
  type Kestrel,
  type Logger,
} from "@michaelthielemann/kestrel";

/** How long a body that is not `multipart/form-data` may take to arrive when `jsonBodyReadTimeoutMs` is unset: 30 s. */
export const DEFAULT_JSON_BODY_READ_TIMEOUT_MS = 30_000;

export interface KestrelHandlerOptions extends ClientIpOptions {
  mountPath?: string;
  maxBodyBytes?: number;
  /** The limit for a JSON body, and for the fields of a `multipart/form-data` body together; 1 MiB when unset. Never above `maxBodyBytes`. */
  maxJsonBodyBytes?: number;
  /** The most bytes of request bodies this handler holds at the same time, each until its run has ended; when unset, room for eight uploads and four JSON bodies of the largest size. Four times `maxJsonBodyBytes` of it are for JSON bodies and the fields of multipart bodies, the rest is for uploads, and neither part gives room to the other. A body that does not fit is answered with 503. */
  maxBufferedBodyBytes?: number;
  /** How long reading a streamed body that is not `multipart/form-data` may take before the handler answers 408; 30 s when unset. Never above `bodyReadTimeoutMs` when that is set. */
  jsonBodyReadTimeoutMs?: number;
  /** How long reading any streamed body may take before the handler answers 408; unset, a `multipart/form-data` body waits as long as the host lets the request run. */
  bodyReadTimeoutMs?: number;
  multipart?: MultipartLimits;
  inlineTypes?: readonly string[];
  /** Writes one `"http"` line per request, `logger.error` from status 500 and `logger.info` below, with the same fields as the core server's line; a refusal before the pipeline adds `reason`. A handler that throws adds the line `"http handler failed"` with the error. Without it the handler logs nothing. */
  logger?: Logger;
}

export type KestrelRunner = Pick<Kestrel, "run" | "triggers">;

function stripMount(pathname: string, mountPath: string): string | null {
  if (mountPath === "" || mountPath === "/") return pathname;
  if (pathname === mountPath) return "/";
  return pathname.startsWith(mountPath + "/") ? pathname.slice(mountPath.length) : null;
}

const WITH_BODY = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const routed = new WeakMap<H3Event, string>();

/** The pipeline a `createKestrelHandler` handler routed this event to; `undefined` before it ran or when no route matched. */
export function routedPipeline(event: H3Event): string | undefined {
  return routed.get(event);
}

function preBuffered(event: H3Event): boolean {
  const req = event.node.req;
  return (
    event._requestBody !== undefined ||
    event.web?.request?.body != null ||
    Symbol.for("h3RawBody") in req ||
    "rawBody" in req ||
    "body" in req ||
    "__unenv__" in req
  );
}

async function readBody(
  event: H3Event,
  maxBytes: number,
  timeoutMs: number | undefined,
  lease: BodyLease | undefined,
): Promise<Uint8Array> {
  const contentLength = event.node.req.headers["content-length"];
  if (!preBuffered(event)) return readRequestBody(event.node.req, maxBytes, contentLength, timeoutMs, lease);
  const body = await readRawBody(event, false);
  return readRequestBody(body === undefined ? [] : [body], maxBytes, contentLength, undefined, lease);
}

async function respond(event: H3Event, response: HttpResponse): Promise<Buffer | string> {
  setResponseStatus(event, response.status);
  setResponseHeaders(event, response.headers);
  for (const cookie of response.cookies ?? []) appendResponseHeader(event, "set-cookie", cookie);
  return typeof response.body === "string" ? response.body : Buffer.from(response.body);
}

function rawPathname(event: H3Event): string {
  return (
    (event.node.req.originalUrl ?? event.path).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] || "/"
  );
}

function positiveInteger(name: string, value: number | undefined): number | undefined {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0))
    throw new Error(`createKestrelHandler: ${name} must be a positive integer, got ${String(value)}`);
  return value;
}

/** Throws when `maxJsonBodyBytes`, `maxBufferedBodyBytes`, `jsonBodyReadTimeoutMs` or `bodyReadTimeoutMs` is set to anything but a positive integer, and when `maxBufferedBodyBytes` has no room for one body of `maxBodyBytes` beside the part for JSON. */
export function createKestrelHandler(kestrel: KestrelRunner, options: KestrelHandlerOptions = {}): EventHandler {
  const maxJsonBodyBytes = positiveInteger("maxJsonBodyBytes", options.maxJsonBodyBytes);
  const bodyReadTimeoutMs = positiveInteger("bodyReadTimeoutMs", options.bodyReadTimeoutMs);
  const jsonReadTimeoutMs = Math.min(
    positiveInteger("jsonBodyReadTimeoutMs", options.jsonBodyReadTimeoutMs) ?? DEFAULT_JSON_BODY_READ_TIMEOUT_MS,
    bodyReadTimeoutMs ?? Number.POSITIVE_INFINITY,
  );
  const mountPath = (options.mountPath ?? "").replace(/(?<!\/)\/+$/, "");
  const maxBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
  const budget = createBodyBudget({
    maxBodyBytes,
    maxJsonBodyBytes,
    maxBufferedBodyBytes: positiveInteger("maxBufferedBodyBytes", options.maxBufferedBodyBytes),
    setting: "maxBufferedBodyBytes",
  });
  const resolveClient = clientIpResolver(options);
  const { logger } = options;

  function handle(
    event: H3Event,
    headers: Record<string, string>,
    requestId: string | undefined,
    ip: string | undefined,
  ): Promise<HttpHandled> {
    const read = (maxBytes: number, multipart: boolean, lease?: BodyLease): Promise<Uint8Array | undefined> =>
      WITH_BODY.has(event.method)
        ? readBody(event, maxBytes, multipart ? bodyReadTimeoutMs : jsonReadTimeoutMs, lease)
        : Promise.resolve(undefined);
    return handleHttp({
      method: event.method,
      target: event.node.req.originalUrl ?? event.path,
      url: () => getRequestURL(event),
      path: (url) => stripMount(url.pathname, mountPath),
      headers,
      req: event.node.req,
      routes: kestrel.triggers.http,
      run: (pipeline, input) => kestrel.run(pipeline, input),
      read,
      budget,
      maxBodyBytes,
      maxJsonBodyBytes,
      multipart: options.multipart,
      inlineTypes: options.inlineTypes,
      requestId,
      ip,
      routed: (pipeline) => routed.set(event, pipeline),
    });
  }

  function report(
    event: H3Event,
    begin: number,
    requestId: string | undefined,
    ip: string | undefined,
    handled: HttpHandled,
  ): void {
    if (logger === undefined) return;
    const { response, pipeline, reason, declaredBytes, budgetUse } = handled;
    const path = reason === "invalid path: dot segment" ? rawPathname(event) : getRequestURL(event).pathname;
    logHttpLine(logger, {
      runId: response.headers["x-kestrel-run-id"] ?? randomUUID(),
      requestId,
      method: event.method,
      path,
      pipeline,
      status: response.status,
      begin,
      ip,
      reason,
      declaredBytes,
      budgetUse,
    });
  }

  return eventHandler(async (event) => {
    const begin = performance.now();
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(getRequestHeaders(event))) if (typeof v === "string") headers[k] = v;
    const requestId = requestIdOf(headers["x-request-id"]);
    const { ip } = resolveClient(event.node.req);
    let handled: HttpHandled;
    try {
      handled = await handle(event, headers, requestId, ip);
    } catch (err) {
      const pipeline = routed.get(event);
      const runId = randomUUID();
      if (!event.node.res.headersSent)
        setResponseHeaders(
          event,
          requestId === undefined
            ? { "x-kestrel-run-id": runId }
            : { "x-kestrel-run-id": runId, "x-request-id": requestId },
        );
      if (logger !== undefined) {
        const line = { runId, requestId, method: event.method, path: rawPathname(event), pipeline };
        logHttpCrash(logger, line, err);
        logHttpLine(logger, { ...line, status: 500, begin, ip, reason: "handler failed" });
      }
      throw err;
    }
    report(event, begin, requestId, ip, handled);
    return respond(event, handled.response);
  });
}
