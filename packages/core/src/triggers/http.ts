import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { requestIdOf, type ContextInput, type UploadedFile } from "../context.ts";
import { isRecord } from "../guards.ts";
import { logWarn, type Logger } from "../logger.ts";
import { publicHealth, type HealthReading } from "../publicHealth.ts";
import type { Runner } from "../runner.ts";
import { createAllowlist } from "./allowlist.ts";
import { createBodyBudget, type BodyBudget, type BodyBudgetUse, type BodyLease, type BodyPot } from "./bodyBudget.ts";
import {
  BodyTooLarge,
  DEFAULT_MAX_BODY_BYTES,
  InvalidBody,
  jsonBodyLimit,
  readRequestBody,
  UnsupportedMediaType,
  utf8Text,
} from "./bodyRead.ts";
import { bodyRefusal, type BodyRequest } from "./bodyRefusal.ts";
import { httpLogLine, logHttpCrash, logHttpLine } from "./httpLog.ts";
import {
  answerForRun,
  buildResponse,
  crashResponse,
  errorResponse,
  type HttpResponse,
  type ResponseMeta,
} from "./httpResponse.ts";

export {
  BodyBudgetExceeded,
  createBodyBudget,
  type BodyBudget,
  type BodyBudgetOptions,
  type BodyBudgetUse,
  type BodyLease,
  type BodyPot,
} from "./bodyBudget.ts";
export {
  BodyTooLarge,
  readRequestBody,
  DEFAULT_MAX_JSON_BODY_BYTES,
  DEFAULT_MAX_BODY_BYTES,
  jsonBodyLimit,
  UnsupportedMediaType,
} from "./bodyRead.ts";
export { bodyRefusal, type BodyRefusal, type BodyRequest } from "./bodyRefusal.ts";
export { httpLogLine, logHttpCrash, logHttpLine, type HttpLogEntry } from "./httpLog.ts";
export {
  buildResponse,
  disposition,
  errorResponse,
  responseForRun,
  type ConditionalRequest,
  type HttpResponse,
  type ResponseMeta,
} from "./httpResponse.ts";

export interface Route {
  method: string;
  segments: readonly string[];
  pipeline: string;
  /**
   * Whether the pipeline reads `ctx.files`. `false` makes both HTTP paths answer 415 to a multipart body
   * before reading it; boot sets it for every route, and a route without it accepts multipart.
   */
  files?: boolean;
}

export function parseRoute(http: string, pipeline: string): Route {
  const [method, path] = http.split(" ");
  if (method === undefined || path === undefined || !path.startsWith("/"))
    throw new Error(`invalid http trigger "${http}": expected "<METHOD> /<path>"`);
  const segments = path === "/" ? [] : path.slice(1).split("/");
  if (segments.some((s) => s === "")) throw new Error(`invalid http trigger "${http}": empty path segment`);
  const wildcard = segments.findIndex((s) => s.startsWith("*"));
  if (wildcard !== -1 && wildcard !== segments.length - 1)
    throw new Error(`invalid http trigger "${http}": wildcard must be the last segment`);
  return { method, segments, pipeline };
}

function specificity(segment: string | undefined): number {
  if (segment === undefined) return 1;
  if (segment.startsWith("*")) return 0;
  if (segment.startsWith(":")) return 2;
  return 3;
}

function bySpecificity(a: Route, b: Route): number {
  const len = Math.max(a.segments.length, b.segments.length);
  for (let i = 0; i < len; i++) {
    const diff = specificity(b.segments[i]) - specificity(a.segments[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function decodeSegment(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

/**
 * Whether the path of a raw request target has a `.` or `..` segment, literal or percent-encoded, with
 * `/` or `\` as separator. A URL parser resolves such a segment, so the routed path would differ from
 * the one the request named; both HTTP paths answer 400 instead.
 */
export function hasDotSegment(target: string): boolean {
  const path = target.split(/[?#]/, 1)[0] ?? "";
  return path.split(/[/\\]/).some((segment) => {
    const plain = segment.replace(/%2e/gi, ".");
    return plain === "." || plain === "..";
  });
}

/** Method plus segment shape; two routes differing only in a param name are the same pattern. */
export function routePattern(route: Route): string {
  return `${route.method} /${route.segments.map((s) => (s.startsWith(":") ? ":" : s.startsWith("*") ? "*" : s)).join("/")}`;
}

const sortedRoutes = new WeakMap<readonly Route[], { length: number; sorted: readonly Route[] }>();

function sortedBySpecificity(routes: readonly Route[]): readonly Route[] {
  const cached = sortedRoutes.get(routes);
  if (cached !== undefined && cached.length === routes.length) return cached.sorted;
  const sorted = [...routes].sort(bySpecificity);
  sortedRoutes.set(routes, { length: routes.length, sorted });
  return sorted;
}

const PATH_CONTROL = /[/\\\0]/;

function hasPathControl(decoded: string): boolean {
  return PATH_CONTROL.test(decoded);
}

/**
 * The route a request path matches and its decoded params. Per segment a literal beats a `:param`, which beats the
 * end of a route, which beats a `*rest`. The order is computed once per `routes` array and kept while its length
 * stays the same; an array that grew or shrank is sorted again, an element overwritten in place goes unnoticed.
 * A `:param` does not match a segment that decodes to `.`, `..` or a value holding `/`, `\` or NUL; a `*rest` does
 * not match a segment holding `/`, `\` or NUL but does match `.` and `..` segments, so a direct caller refuses dot
 * segments with `hasDotSegment` first, as the HTTP server and the h3 adapter do.
 */
export function matchRoute(
  routes: readonly Route[],
  method: string,
  pathname: string,
): { route: Route; params: Record<string, string> } | undefined {
  const parts =
    pathname === "/"
      ? []
      : pathname
          .replace(/(?<!\/)\/+$/, "")
          .slice(1)
          .split("/");
  for (const route of sortedBySpecificity(routes)) {
    if (route.method !== method) continue;
    const last = route.segments[route.segments.length - 1];
    const wildcard = last?.startsWith("*") ? route.segments.length - 1 : -1;
    if (wildcard === -1 ? route.segments.length !== parts.length : parts.length < wildcard) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (const [i, seg] of route.segments.entries()) {
      if (i === wildcard) {
        const rest = parts.slice(i).map(decodeSegment);
        if (rest.some((p) => p === undefined || hasPathControl(p))) ok = false;
        else params[seg.slice(1)] = rest.join("/");
        break;
      }
      const raw = parts[i];
      const part = raw === undefined ? undefined : decodeSegment(raw);
      if (part === undefined || (seg.startsWith(":") && (hasPathControl(part) || part === "." || part === "..")))
        ok = false;
      else if (seg.startsWith(":")) params[seg.slice(1)] = part;
      else if (seg !== part) ok = false;
      if (!ok) break;
    }
    if (ok) return { route, params };
  }
  return undefined;
}

const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json$/;

export function parseQuery(searchParams: URLSearchParams): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of new Set(searchParams.keys())) {
    const values = searchParams.getAll(key);
    payload[key] = values.length > 1 ? values : values[0];
  }
  return payload;
}

export interface ParsedBody {
  payload: Record<string, unknown>;
  files: UploadedFile[];
}

/** Caps on the parts of one `multipart/form-data` body; a part with a `filename` is a file, any other a field. */
export interface MultipartLimits {
  maxParts: number;
  maxFiles: number;
  maxFields: number;
}

/** The default `MultipartLimits`. */
export const DEFAULT_MULTIPART_LIMITS: MultipartLimits = { maxParts: 120, maxFiles: 20, maxFields: 100 };

function mediaTypeOf(contentType: string): string {
  return (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
}

/** Whether a `Content-Type` announces a `multipart/form-data` body. */
export function isMultipart(contentType: string): boolean {
  return mediaTypeOf(contentType) === "multipart/form-data";
}

function isJson(contentType: string): boolean {
  return JSON_TYPE.test(mediaTypeOf(contentType));
}

function unsupportedMediaType(
  contentType: string,
  accepted = "application/json or multipart/form-data",
): UnsupportedMediaType {
  return new UnsupportedMediaType(`content type "${mediaTypeOf(contentType)}" is not supported; send ${accepted}`);
}

class InvalidMultipart extends InvalidBody {
  constructor(reason: string) {
    super(`invalid multipart body: ${reason}`);
  }
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function mediaTypeParameters(contentType: string): Map<string, string> {
  const params = new Map<string, string>();
  let at = contentType.indexOf(";");
  if (at === -1) return params;
  while (at < contentType.length) {
    at += 1;
    while (contentType[at] === " " || contentType[at] === "\t") at += 1;
    if (at >= contentType.length) break;
    if (contentType[at] === ";") continue;
    const eq = contentType.indexOf("=", at);
    if (eq === -1) throw new InvalidMultipart("malformed Content-Type parameter");
    const name = contentType.slice(at, eq).toLowerCase();
    if (!TOKEN.test(name)) throw new InvalidMultipart("malformed Content-Type parameter");
    let value = "";
    at = eq + 1;
    if (contentType[at] === '"') {
      at += 1;
      for (;;) {
        const c = contentType[at];
        if (c === undefined) throw new InvalidMultipart("unterminated quoted Content-Type parameter");
        if (c === '"') break;
        if (c === "\\") at += 1;
        value += contentType[at] ?? "";
        at += 1;
      }
      at += 1;
    } else {
      const stop = contentType.indexOf(";", at);
      value = contentType.slice(at, stop === -1 ? contentType.length : stop).trimEnd();
      if (!TOKEN.test(value)) throw new InvalidMultipart("malformed Content-Type parameter");
      at = stop === -1 ? contentType.length : stop;
    }
    while (contentType[at] === " " || contentType[at] === "\t") at += 1;
    if (at < contentType.length && contentType[at] !== ";")
      throw new InvalidMultipart("malformed Content-Type parameter");
    if (params.has(name)) throw new InvalidMultipart(`duplicate Content-Type parameter "${name}"`);
    params.set(name, value);
  }
  return params;
}

function boundaryOf(contentType: string): string {
  const boundary = mediaTypeParameters(contentType).get("boundary");
  if (boundary === undefined || boundary.length === 0 || boundary.length > 70)
    throw new InvalidMultipart("missing or malformed boundary");
  return boundary;
}

function tooMany(count: number, limit: number, what: string): void {
  if (count > limit) throw new BodyTooLarge(`multipart body has more than ${limit} ${what}`);
}

function formDataName(raw: string): string {
  return raw.replace(/%0A/gi, "\n").replace(/%0D/gi, "\r").replace(/%22/gi, '"');
}

function dispositionOf(headers: string): { name: string; filename?: string } {
  const line = headers.split("\r\n").find((l) => /^content-disposition\s*:/i.test(l));
  if (line === undefined) throw new InvalidMultipart("part without Content-Disposition");
  const value = line.slice(line.indexOf(":") + 1).trim();
  if (!/^form-data\s*(;|$)/i.test(value)) throw new InvalidMultipart("part is not form-data");
  const found: Record<string, string> = {};
  for (const match of value.matchAll(/;\s*([!#$%&'*+.^_`|~0-9A-Za-z-]+)\s*=\s*(?:"([^"]*)"|([^;\s]*))/g)) {
    const key = (match[1] ?? "").toLowerCase();
    if (key !== "name" && key !== "filename") continue;
    if (key in found) throw new InvalidMultipart(`duplicate ${key} in Content-Disposition`);
    found[key] = formDataName(match[2] ?? match[3] ?? "");
  }
  if (found.name === undefined) throw new InvalidMultipart("part without a name");
  return found.filename === undefined ? { name: found.name } : { name: found.name, filename: found.filename };
}

function partContentType(headers: string): string {
  const line = headers.split("\r\n").find((l) => /^content-type\s*:/i.test(l));
  const value =
    line === undefined
      ? ""
      : line
          .slice(line.indexOf(":") + 1)
          .trim()
          .toLowerCase();
  return value === "" ? "application/octet-stream" : value;
}

const CRLF = Buffer.from("\r\n");
const HEADERS_END = Buffer.from("\r\n\r\n");

function parseMultipart(
  body: Uint8Array,
  contentType: string,
  limits: MultipartLimits,
  onField: ((bytes: number) => void) | undefined,
): ParsedBody {
  const boundary = boundaryOf(contentType);
  const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const opening = Buffer.from(`--${boundary}`);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const payload: Record<string, unknown> = {};
  const files: UploadedFile[] = [];
  let at = buf.subarray(0, opening.length).equals(opening) ? 0 : buf.indexOf(delimiter);
  if (at === -1) throw new InvalidMultipart("no boundary delimiter");
  if (at > 0) at += CRLF.length;
  let parts = 0;
  let fileCount = 0;
  for (;;) {
    let cursor = at + opening.length;
    if (buf[cursor] === 0x2d && buf[cursor + 1] === 0x2d) return { payload, files };
    while (buf[cursor] === 0x20 || buf[cursor] === 0x09) cursor += 1;
    if (!buf.subarray(cursor, cursor + CRLF.length).equals(CRLF))
      throw new InvalidMultipart("malformed boundary delimiter");
    parts += 1;
    tooMany(parts, limits.maxParts, "parts");
    const headersStart = cursor + CRLF.length;
    const emptyHeaders = buf.subarray(headersStart, headersStart + CRLF.length).equals(CRLF);
    const headersEnd = emptyHeaders ? headersStart : buf.indexOf(HEADERS_END, headersStart);
    if (headersEnd === -1) throw new InvalidMultipart("unterminated part headers");
    const headers = utf8Text(buf.subarray(headersStart, headersEnd), "the header of a part");
    const disposition = dispositionOf(headers);
    if (disposition.filename !== undefined) fileCount += 1;
    tooMany(fileCount, limits.maxFiles, "files");
    tooMany(parts - fileCount, limits.maxFields, "fields");
    const dataStart = headersEnd + (emptyHeaders ? CRLF.length : HEADERS_END.length);
    const next = buf.indexOf(delimiter, dataStart);
    if (next === -1) throw new InvalidMultipart("no closing boundary delimiter");
    const data = buf.subarray(dataStart, next);
    if (disposition.filename === undefined) {
      onField?.(data.byteLength);
      payload[disposition.name] = utf8Text(data, `the field "${disposition.name.slice(0, 100)}"`);
    } else
      files.push({
        field: disposition.name,
        filename: disposition.filename,
        contentType: partContentType(headers),
        data: Uint8Array.prototype.slice.call(data),
      });
    at = next + CRLF.length;
  }
}

/**
 * Parses a JSON or `multipart/form-data` body. Multipart is parsed part by part against the one
 * `boundary` of a well-formed `Content-Type` (a malformed or repeated parameter is refused), and the
 * first part past `limits` throws `BodyTooLarge` before it is decoded; a body that never reaches its
 * closing delimiter is refused. `onField` gets the bytes of each multipart field before it is decoded; what it
 * throws refuses the body.
 */
export async function parseRequestBody(
  contentType: string,
  body: Uint8Array,
  limits: MultipartLimits = DEFAULT_MULTIPART_LIMITS,
  onField?: (bytes: number) => void,
): Promise<ParsedBody> {
  if (isMultipart(contentType)) return parseMultipart(body, contentType, limits, onField);
  const text = utf8Text(body, "the body");
  if (text.trim() === "") return { payload: {}, files: [] };
  if (!isJson(contentType)) throw unsupportedMediaType(contentType);
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new InvalidBody("body must be a JSON object");
  return { payload: parsed, files: [] };
}

/** The 415 answer, before any body is read, to a multipart body for a route whose pipeline reads no files. */
export function multipartRefusal(route: Route, contentType: string, requestId?: string): HttpResponse | undefined {
  if (route.files !== false || !isMultipart(contentType)) return undefined;
  return errorResponse(415, "this route does not accept multipart/form-data", requestId);
}

function responseCookies(response: HttpResponse): string[] {
  const own = response.headers["set-cookie"];
  return [...(own === undefined ? [] : [own]), ...(response.cookies ?? [])];
}

function write(res: ServerResponse, response: HttpResponse): void {
  const cookies = responseCookies(response);
  res.writeHead(
    response.status,
    cookies.length > 0 ? { ...response.headers, "set-cookie": cookies } : response.headers,
  );
  res.end(typeof response.body === "string" ? response.body : Buffer.from(response.body));
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export interface HttpTimeouts {
  /** How long a request may take to arrive, and from its headers on how long its body may; 30 s when unset. `0` turns `server.requestTimeout` off, and a body then has 30 s. */
  requestMs?: number;
  headersMs?: number;
  keepAliveMs?: number;
}

export interface ClientIpOptions {
  trustProxy?: boolean;
  proxyHops?: number;
  trustedHeader?: string;
  /**
   * Peers whose forwarding headers are believed, as addresses or CIDR ranges; default `LOOPBACK_PROXIES`.
   * A request from any other peer is attributed to the peer itself. A connection without a peer address
   * (a Unix domain socket, an in-process call) counts as loopback.
   */
  trustedProxies?: readonly string[];
}

/** The default `trustedProxies`: the IPv4 and IPv6 loopback ranges. */
export const LOOPBACK_PROXIES: readonly string[] = ["127.0.0.0/8", "::1"];

/** The part of an incoming request the client address is derived from. */
export interface PeerRequest {
  headers: IncomingHttpHeaders;
  socket?: { remoteAddress?: string | undefined } | null;
}

/** The client address of one request under a peer policy. */
export interface ClientAddress {
  /** The client address; absent when none can be derived. */
  ip?: string;
  /** `true` when `trustedHeader` is set and a trusted proxy sent the request without it. */
  missingHeader: boolean;
  /** Set when a peer outside `trustedProxies` sent the forwarding header the policy reads; the header was ignored. */
  forwardingIgnored?: true;
  /** Set when the policy reads no forwarding header (neither `trustProxy` nor `trustedHeader` is set) and the request carries `X-Forwarded-For`; the address is the peer's. */
  forwardingUnconfigured?: true;
}

/** Options of `forwardingWarner`. */
export interface ForwardingWarnerOptions {
  /** How long one peer stays quiet after a warning; default one hour. */
  intervalMs?: number;
  /** How many peers are remembered before the memory is cleared; default 1000. */
  maxPeers?: number;
  now?: () => number;
}

/**
 * A rate-limited warning for requests whose forwarding headers were ignored: one line per peer and interval, so a
 * proxy missing from `trustedProxies` shows up in the log. The function takes the request's `ClientAddress` as an
 * optional second argument; with `forwardingUnconfigured` set, the line names `trustProxy` and `trustedHeader`
 * instead of `trustedProxies`.
 */
export function forwardingWarner(
  warn: (message: string) => void,
  options: ForwardingWarnerOptions = {},
): (peer: string | undefined, client?: ClientAddress) => void {
  const { intervalMs = 60 * 60 * 1000, maxPeers = 1000, now = Date.now } = options;
  const last = new Map<string, number>();
  return (peer, client) => {
    const key = peer ?? "local";
    const at = now();
    const previous = last.get(key);
    if (previous !== undefined && at - previous < intervalMs) return;
    if (!last.has(key) && last.size >= maxPeers) last.clear();
    last.set(key, at);
    warn(
      client?.forwardingUnconfigured === true
        ? `forwarding header from ${key} ignored: no forwarding header is trusted; set trustProxy or trustedHeader if a proxy sits in front of the server`
        : `forwarding header from ${key} ignored: the peer is not in trustedProxies; list the proxy there if it is one`,
    );
  };
}

export interface HttpOptions extends ClientIpOptions {
  allow?: readonly string[];
  corsOrigin?: string;
  maxBodyBytes?: number;
  /** The limit for a JSON body, and for the fields of a `multipart/form-data` body together; 1 MiB when unset. Never above `maxBodyBytes`. */
  maxJsonBodyBytes?: number;
  /** The most bytes of request bodies held at the same time, see `createBodyBudget`; when unset, room for eight uploads and four JSON bodies of the largest size. */
  maxBufferedBodyBytes?: number | undefined;
  multipart?: MultipartLimits;
  healthPath?: string | null;
  /** Read on every request to `healthPath`; the answer holds what `publicHealth` leaves of it. */
  health?: () => HealthReading;
  inlineTypes?: readonly string[];
  timeouts?: HttpTimeouts;
}

function headerValues(value: string | string[] | undefined): string[] {
  return (Array.isArray(value) ? value : value === undefined ? [] : [value])
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

function addressed(ip: string | undefined): ClientAddress {
  return ip === undefined ? { missingHeader: false } : { ip, missingHeader: false };
}

/**
 * Compiles a peer policy once into a function that derives each request's client address. Forwarding
 * headers count only from a peer in `trustedProxies`: `trustedHeader` gives the value that peer set last,
 * `trustProxy` the `X-Forwarded-For` entry `proxyHops` from the right. Throws on an invalid
 * `trustedProxies` entry.
 */
export function clientIpResolver(options: boolean | ClientIpOptions = {}): (req: PeerRequest) => ClientAddress {
  const {
    trustProxy = false,
    proxyHops = 1,
    trustedHeader,
    trustedProxies = LOOPBACK_PROXIES,
  } = typeof options === "boolean" ? { trustProxy: options } : options;
  const proxies = createAllowlist(trustedProxies);
  const header = trustedHeader?.toLowerCase();
  return (req) => {
    const peer = req.socket?.remoteAddress || undefined;
    const fromProxy = proxies !== null && proxies.check(peer ?? "127.0.0.1");
    if (header === undefined && !trustProxy)
      return req.headers["x-forwarded-for"] === undefined
        ? addressed(peer)
        : { ...addressed(peer), forwardingUnconfigured: true };
    if (!fromProxy) {
      const forwarded = req.headers[header ?? "x-forwarded-for"] !== undefined;
      return forwarded ? { ...addressed(peer), forwardingIgnored: true } : addressed(peer);
    }
    if (header !== undefined) {
      const ip = headerValues(req.headers[header]).at(-1);
      return ip === undefined ? { missingHeader: true } : addressed(ip);
    }
    const chain = headerValues(req.headers["x-forwarded-for"]);
    return addressed(chain.length >= proxyHops ? chain[chain.length - proxyHops] : undefined);
  };
}

/** The client address of one request under a peer policy (see `clientIpResolver`). */
export function clientIp(req: PeerRequest, options: boolean | ClientIpOptions = {}): string | undefined {
  return clientIpResolver(options)(req).ip;
}

interface Answer {
  response: HttpResponse;
  pipeline?: string;
  reason?: string;
  declaredBytes?: number;
  budgetUse?: BodyBudgetUse;
  path?: string;
}

function bodyPot(contentType: string): BodyPot | undefined {
  if (isMultipart(contentType)) return "files";
  return isJson(contentType) ? "json" : undefined;
}

async function refuseAnyBody({ read }: HttpRequestInput, unsupported: UnsupportedMediaType): Promise<ParsedBody> {
  try {
    const body = await read(0, false);
    if (body === undefined || body.byteLength === 0) return { payload: {}, files: [] };
  } catch (err) {
    if (!(err instanceof BodyTooLarge)) throw err;
  }
  throw unsupported;
}

async function receiveBody(
  request: HttpRequestInput,
  contentType: string,
  route: Route,
  lease: BodyLease | undefined,
): Promise<ParsedBody> {
  const pot = bodyPot(contentType);
  if (pot === undefined)
    return refuseAnyBody(
      request,
      unsupportedMediaType(contentType, route.files === false ? "application/json" : undefined),
    );
  const jsonLimit = jsonBodyLimit(request.maxBodyBytes, request.maxJsonBodyBytes);
  const body = await request.read(pot === "files" ? request.maxBodyBytes : jsonLimit, pot === "files", lease);
  let fieldBytes = 0;
  return parseRequestBody(contentType, body ?? new Uint8Array(), request.multipart, (bytes) => {
    fieldBytes += bytes;
    if (fieldBytes > jsonLimit) throw new BodyTooLarge(`the fields of the multipart body exceed ${jsonLimit} bytes`);
    lease?.moveToJson(bytes);
  });
}

/** One request as an HTTP path hands it to `handleHttp`. */
export interface HttpRequestInput {
  method: string;
  /** The raw request target, as received; a dot segment in it is refused with 400. */
  target: string;
  /** Parses the request URL, called only for a target without a dot segment: its query becomes `ctx.query`, its path is named in a 404. */
  url: () => URL;
  /** The path matched against `routes` and named in the trigger, called after `url`: the URL path without a mount path, `null` for a request outside the mount. */
  path: (url: URL) => string | null;
  headers: Record<string, string>;
  /** The request whose headers and socket explain a body that could not be read. */
  req: BodyRequest;
  routes: readonly Route[];
  run: Runner;
  /** Reads the body, refusing more than `maxBytes` with `BodyTooLarge`; `maxBytes` is 0 for a type no route accepts, so that nothing of such a body is read. `multipart` says whether it is `multipart/form-data`. `lease` is set with a `budget` and counts what `readRequestBody` reads once it is passed on. Resolves `undefined` for a request without a body. */
  read: (maxBytes: number, multipart: boolean, lease?: BodyLease) => Promise<Uint8Array | undefined>;
  /** The budget the body counts against until its run has ended; unset, nothing limits the bodies of all requests together. */
  budget?: BodyBudget | undefined;
  /** The limit for a `multipart/form-data` body. */
  maxBodyBytes: number;
  /** The limit for a JSON body, and for the fields of a `multipart/form-data` body together; 1 MiB when unset, and never above `maxBodyBytes`. */
  maxJsonBodyBytes?: number | undefined;
  multipart?: MultipartLimits | undefined;
  inlineTypes?: readonly string[] | undefined;
  requestId?: string | undefined;
  ip?: string | undefined;
  /** Called with the pipeline once a route matched, before the body is read. */
  routed?: (pipeline: string) => void;
}

/** The answer of `handleHttp`, with what the `http` log line records about it. */
export interface HttpHandled {
  response: HttpResponse;
  pipeline?: string;
  /** Why the request was refused before its pipeline ran. */
  reason?: string;
  declaredBytes?: number;
  /** Set when the body did not fit beside those of the other requests. */
  budgetUse?: BodyBudgetUse;
}

/**
 * Answers one HTTP request the way both HTTP paths do: a dot segment in the target is refused with 400, a path
 * no route matches with 404, a body of a type the route does not accept with 415 before it is read, and a body that
 * cannot be read or parsed with the answer of `bodyRefusal`; otherwise the pipeline runs and its result becomes the
 * response, a 304 included. The body is read through `read`, with the limit chosen here from the declared
 * `Content-Type`; its bytes count against `budget` until the run has ended.
 */
export async function handleHttp(request: HttpRequestInput): Promise<HttpHandled> {
  const { method, headers, requestId } = request;
  if (hasDotSegment(request.target))
    return {
      response: errorResponse(400, "invalid path: dot segment", requestId),
      reason: "invalid path: dot segment",
    };
  const url = request.url();
  const path = request.path(url);
  const match = path === null ? undefined : matchRoute(request.routes, method, path);
  if (match === undefined || path === null)
    return { response: errorResponse(404, `no route for ${method} ${url.pathname}`, requestId), reason: "no route" };
  const pipeline = match.route.pipeline;
  request.routed?.(pipeline);

  const contentType = headers["content-type"] ?? "";
  const refusal = multipartRefusal(match.route, contentType, requestId);
  if (refusal !== undefined)
    return { response: refusal, pipeline, reason: "this route does not accept multipart/form-data" };
  const pot = bodyPot(contentType);
  const lease = pot === undefined ? undefined : request.budget?.open(pot);
  try {
    let body: ParsedBody;
    try {
      body = await receiveBody(request, contentType, match.route, lease);
    } catch (err) {
      return { ...bodyRefusal(err, request.req, requestId), pipeline };
    }
    const query = parseQuery(url.searchParams);
    const input: ContextInput = {
      trigger: { kind: "http", name: `${method} ${path}` },
      payload: { ...query, ...body.payload },
      body: body.payload,
      query,
      params: match.params,
      headers,
      files: body.files,
    };
    if (request.ip !== undefined) input.ip = request.ip;
    return {
      ...answerForRun(await request.run(pipeline, input), request.inlineTypes, {
        method,
        ifNoneMatch: headers["if-none-match"],
      }),
      pipeline,
    };
  } finally {
    lease?.release();
  }
}

function rawPath(req: IncomingMessage): string {
  return (req.url ?? "/").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] || "/";
}

function refusalReason(client: ClientAddress, ip: string | undefined, trustedHeader: string | undefined): string {
  if (client.missingHeader) return `header ${trustedHeader ?? ""} missing`;
  return ip === undefined ? "client address unknown, so not in http.allow" : `${ip} is not in http.allow`;
}

export function createHttpServer(
  routes: readonly Route[],
  run: Runner,
  logger: Logger,
  options: HttpOptions = {},
): Server {
  const healthPath = options.healthPath === undefined ? "/health" : options.healthPath;
  const allowlist = createAllowlist(options.allow ?? []);
  const resolveClient = clientIpResolver(options);
  const forwardedOnly = options.trustProxy === true && options.trustedHeader === undefined;
  const warnForwarding = forwardingWarner((message) => logWarn(logger, message));
  const budget = createBodyBudget({
    maxBodyBytes: options.maxBodyBytes,
    maxJsonBodyBytes: options.maxJsonBodyBytes,
    maxBufferedBodyBytes: options.maxBufferedBodyBytes,
    setting: "http.maxBufferedBodyBytes",
  });
  const requestMs = options.timeouts?.requestMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const bodyReadTimeoutMs = requestMs === 0 ? DEFAULT_REQUEST_TIMEOUT_MS : requestMs;
  const server = createServer((req, res) => {
    const begin = performance.now();
    const requestId = requestIdOf(req.headers["x-request-id"]);
    const client = resolveClient(req);
    if (client.forwardingIgnored || client.forwardingUnconfigured) warnForwarding(req.socket.remoteAddress, client);
    const probe = healthPath !== null && req.method === "GET" && rawPath(req) === healthPath;
    const unforwarded =
      client.missingHeader ||
      (forwardedOnly && client.ip === undefined && req.headers["x-forwarded-for"] === undefined);
    const ip = unforwarded && probe ? req.socket.remoteAddress : client.ip;
    if ((client.missingHeader && !probe) || (allowlist !== null && !allowlist.check(ip))) {
      const answer: Answer = {
        response: errorResponse(403, "forbidden", requestId),
        reason: refusalReason(client, ip, options.trustedHeader),
        path: rawPath(req),
      };
      logRequest(req, begin, requestId, ip, answer);
      write(res, answer.response);
      return;
    }
    if (options.corsOrigin !== undefined) {
      res.setHeader("access-control-allow-origin", options.corsOrigin);
      res.setHeader("access-control-allow-headers", "content-type, authorization, x-request-id");
      res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      res.setHeader("access-control-expose-headers", "x-kestrel-run-id, x-request-id, retry-after");
      res.setHeader("vary", "origin");
      if (req.method === "OPTIONS") {
        const runId = randomUUID();
        res.writeHead(204, {
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "access-control-max-age": "600",
          "x-kestrel-run-id": runId,
          ...(requestId === undefined ? {} : { "x-request-id": requestId }),
        });
        res.end();
        logger.info(
          "http",
          httpLogLine({
            runId,
            requestId,
            method: req.method,
            path: rawPath(req),
            status: 204,
            begin,
            ip,
            reason: "cors preflight",
          }),
        );
        return;
      }
    }
    void answer(req, res, begin, requestId, ip).catch((err: unknown) => {
      const response = res.headersSent ? undefined : crashResponse(requestId);
      logHttpCrash(
        logger,
        { runId: response?.headers["x-kestrel-run-id"], requestId, method: req.method, path: rawPath(req) },
        err,
      );
      if (response !== undefined) write(res, response);
    });
  });
  server.requestTimeout = requestMs;
  server.headersTimeout = options.timeouts?.headersMs ?? 10_000;
  server.keepAliveTimeout = options.timeouts?.keepAliveMs ?? 5_000;
  return server;

  async function answer(
    req: IncomingMessage,
    res: ServerResponse,
    begin: number,
    requestId: string | undefined,
    ip: string | undefined,
  ): Promise<void> {
    let pipeline: string | undefined;
    let answered: Answer | undefined;
    try {
      answered = await handle(req, res, requestId, ip, (name) => {
        pipeline = name;
      });
    } catch (err) {
      answered = {
        response: crashResponse(requestId),
        reason: "handler failed",
        path: rawPath(req),
        ...(pipeline === undefined ? {} : { pipeline }),
      };
      logHttpCrash(
        logger,
        {
          runId: answered.response.headers["x-kestrel-run-id"],
          requestId,
          method: req.method,
          path: rawPath(req),
          pipeline,
        },
        err,
      );
    }
    if (answered === undefined) return;
    logRequest(req, begin, requestId, ip, answered);
    if (!res.headersSent) write(res, answered.response);
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    requestId: string | undefined,
    ip: string | undefined,
    routed: (pipeline: string) => void,
  ): Promise<Answer | undefined> {
    const target = req.url ?? "/";
    const dotSegment = hasDotSegment(target);
    const url = dotSegment ? undefined : new URL(target, "http://localhost");
    if (healthPath && url?.pathname === healthPath && req.method === "GET") {
      const meta: ResponseMeta = requestId === undefined ? { runId: randomUUID() } : { runId: randomUUID(), requestId };
      write(res, buildResponse(...publicHealth(options.health?.()), meta));
      return undefined;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers[k] = v;
    const read = (maxBytes: number, _multipart: boolean, lease?: BodyLease): Promise<Uint8Array> =>
      readRequestBody(req, maxBytes, req.headers["content-length"], bodyReadTimeoutMs, lease);
    const handled = await handleHttp({
      method: req.method ?? "GET",
      target,
      url: () => url ?? new URL(target, "http://localhost"),
      path: (parsed) => parsed.pathname,
      headers,
      req,
      routes,
      run,
      read,
      budget,
      maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
      maxJsonBodyBytes: options.maxJsonBodyBytes,
      multipart: options.multipart,
      inlineTypes: options.inlineTypes,
      requestId,
      ip,
      routed,
    });
    return { ...handled, path: url === undefined ? rawPath(req) : url.pathname };
  }

  function logRequest(
    req: IncomingMessage,
    begin: number,
    requestId: string | undefined,
    ip: string | undefined,
    answer: Answer,
  ): void {
    const { response, pipeline, reason, declaredBytes, budgetUse } = answer;
    logHttpLine(logger, {
      runId: response.headers["x-kestrel-run-id"],
      requestId,
      method: req.method,
      path: answer.path ?? rawPath(req),
      pipeline,
      status: response.status,
      begin,
      ip,
      reason,
      declaredBytes,
      budgetUse,
    });
  }
}
