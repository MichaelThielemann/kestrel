import type { Context, Step, Trigger } from "@michaelthielemann/kestrel/context";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { err, isErr, ok } from "@michaelthielemann/kestrel/result";
import type { Authn, AuthnError, Identity } from "../authn.ts";
import { failure, type KestrelError, type Result } from "../errors.ts";

/** The name of the session cookie when it is not marked `Secure` (plain-HTTP development only). */
export const SESSION_COOKIE = "kestrel_token";

/** The name of the session cookie when it is `Secure`: the `__Host-` prefix makes a browser refuse it with a `Domain` or a narrower `Path`, so a sibling origin cannot plant its own. */
export const SECURE_SESSION_COOKIE = "__Host-kestrel_token";

/** The session cookie's name for a cookie that is, or is not, marked `Secure`. */
export function sessionCookieName(secure: boolean): string {
  return secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
}

/** How the session cookie is written: its lifetime and whether it is marked `Secure`. */
export interface SessionCookieOptions {
  maxAgeSeconds: number;
  secure: boolean;
}

/** A session token found on a request, and whether it came from the `Authorization` header or the session cookie. */
export interface RequestToken {
  token: string;
  source: "bearer" | "cookie";
}

const BEARER = /^bearer /i;

/** The session token of a request: a bearer token wins over the session cookie named `cookieName`; `undefined` when there is neither. */
export function requestToken(headers: Record<string, string>, cookieName: string = SECURE_SESSION_COOKIE): RequestToken | undefined {
  const auth = headers.authorization;
  if (auth && BEARER.test(auth)) return { token: auth.slice(7).trim(), source: "bearer" };
  for (const pair of (headers.cookie ?? "").split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1 || pair.slice(0, eq).trim() !== cookieName) continue;
    const raw = pair.slice(eq + 1).trim();
    if (raw === "") continue;
    try {
      return { token: decodeURIComponent(raw), source: "cookie" };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function attributes(maxAgeSeconds: number, secure: boolean): string {
  return `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly;${secure ? " Secure;" : ""} SameSite=Strict`;
}

/** The `set-cookie` value that hands a session token to a browser: `HttpOnly`, `SameSite=Strict`, `Path=/`, and `Secure` with the `__Host-` name unless turned off. */
export function sessionCookie(token: string, options: SessionCookieOptions): string {
  return `${sessionCookieName(options.secure)}=${encodeURIComponent(token)}; ${attributes(options.maxAgeSeconds, options.secure)}`;
}

/** The `set-cookie` value that removes the session cookie from a browser. */
export function clearedSessionCookie(options: Pick<SessionCookieOptions, "secure">): string {
  return `${sessionCookieName(options.secure)}=; ${attributes(0, options.secure)}`;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function originHost(origin: string): string | undefined {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Why a request authenticated by the session cookie may not act, or `undefined` when it may. Only an
 * HTTP request with an unsafe method is checked: it must come from the same origin, shown by
 * `Sec-Fetch-Site: same-origin` or, from a browser that does not send that header, by an `Origin` whose
 * host is the request's `Host` (or `X-Forwarded-Host`). A request carrying neither is refused.
 */
export function crossOriginRefusal(trigger: Trigger, headers: Record<string, string>): string | undefined {
  if (trigger.kind !== "http") return undefined;
  const method = trigger.name.split(" ")[0]?.toUpperCase() ?? "";
  if (SAFE_METHODS.has(method)) return undefined;
  const site = headers["sec-fetch-site"]?.trim().toLowerCase();
  if (site !== undefined && site !== "") return site === "same-origin" ? undefined : `a ${method} authenticated by the session cookie must come from the same origin (sec-fetch-site: ${site})`;
  const origin = headers.origin;
  if (origin === undefined || origin === "") return `a ${method} authenticated by the session cookie needs a same-origin Origin or Sec-Fetch-Site header, or a bearer token`;
  const host = originHost(origin);
  const candidates = [headers.host, headers["x-forwarded-host"]?.split(",")[0]].filter((h): h is string => h !== undefined && h !== "").map((h) => h.trim().toLowerCase());
  return host !== undefined && candidates.includes(host) ? undefined : `a ${method} authenticated by the session cookie must come from the same origin (origin: ${origin})`;
}

/**
 * The request header that marks a request no person made, such as a page polling for a status in the background.
 * `identifyUser` and `requireUser` then resolve the token through `resolveWithoutActivity` when the module has it,
 * so a session with an idle limit is checked as always but the request does not keep it alive.
 */
export const BACKGROUND_HEADER = "x-kestrel-background";

/** Whether the request carries `BACKGROUND_HEADER` with a value that is not empty. */
export function isBackgroundRequest(headers: Record<string, string>): boolean {
  const value = headers[BACKGROUND_HEADER];
  return value !== undefined && value.trim() !== "";
}

/**
 * The optional request header naming the id of the account the caller expects to act as, as `loadIdentity` answered
 * it, percent-encoded as by `encodeURIComponent` (`accountHeaderValue`), since an id may hold what a header cannot
 * carry. `identifyUser` and `requireUser` then answer `CONFLICT` with `OTHER_ACCOUNT_REASON` when the session belongs
 * to another account or the value is not validly encoded, and `UNAUTHENTICATED` when there is no session. An empty
 * value counts as no header. The header only ever refuses a request.
 */
export const ACCOUNT_HEADER = "x-kestrel-account";

/** The `details.reason` of the `CONFLICT` answered when the session belongs to another account than `ACCOUNT_HEADER` names. */
export const OTHER_ACCOUNT_REASON = "otherAccount";

/** The value of `ACCOUNT_HEADER` for the account with this id. */
export function accountHeaderValue(id: string): string {
  return encodeURIComponent(id);
}

function namesAccount(value: string, id: string): boolean {
  try {
    return decodeURIComponent(value) === id;
  } catch {
    return false;
  }
}

function expectedAccount(headers: Record<string, string>): string | undefined {
  const value = headers[ACCOUNT_HEADER];
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** The message of an `UNAUTHENTICATED` answer of a step that finds no valid session. */
export const NOT_AUTHENTICATED = "authn: not authenticated, no valid session; sign in again";

/** What `sessionSteps` needs of an authn module: `resolve` and `logout`, and `resolveWithoutActivity` from a module that tracks activity. */
export interface SessionAuthn extends Pick<Authn, "resolve" | "logout"> {
  /** `resolve` for a request that is no activity: the session is checked alike, but nothing about it is extended or recorded. */
  resolveWithoutActivity?(token: string): Promise<Result<Identity | null, AuthnError>>;
}

/** The four session steps every authn module registers the same way: `identifyUser`, `requireUser`, `loadIdentity` and `logout`. */
export interface SessionSteps {
  identifyUser: Step;
  requireUser: Step;
  loadIdentity: Step;
  logout: Step;
}

/**
 * The session steps of an authn module, built on its `Authn` and a function answering the options its session
 * cookie is written with, called only while a step runs, so the steps can be listed before the module is set up:
 * `identifyUser` and `requireUser` read the token from a bearer header or the session cookie, refuse a
 * cross-origin state-changing request authenticated by the cookie and resolve a request with `BACKGROUND_HEADER`
 * through `resolveWithoutActivity` when the module has it, and check `ACCOUNT_HEADER` after the origin and the
 * session, a refused request being no activity of the session; `loadIdentity` answers the identity, and
 * `logout` ends the session and removes the cookie. The module keeps its own `login`.
 */
export function sessionSteps(authn: SessionAuthn, cookie: () => SessionCookieOptions): SessionSteps {
  const tokenOf = (ctx: Context): { token: string; refused?: string } | undefined => {
    const found = requestToken(ctx.headers, sessionCookieName(cookie().secure));
    if (!found) return undefined;
    const refused = found.source === "cookie" ? crossOriginRefusal(ctx.trigger, ctx.headers) : undefined;
    return refused === undefined ? { token: found.token } : { token: found.token, refused };
  };
  const resolve = (token: string, quiet: boolean): Promise<Result<Identity | null, AuthnError>> =>
    quiet && authn.resolveWithoutActivity !== undefined ? authn.resolveWithoutActivity(token) : authn.resolve(token);
  const unauthenticated = () => err(failure("UNAUTHENTICATED", NOT_AUTHENTICATED));
  const sessionOf = async (ctx: Context, token: string): Promise<Result<Identity | null, KestrelError>> => {
    const background = isBackgroundRequest(ctx.headers);
    const account = expectedAccount(ctx.headers);
    if (account === undefined) return resolve(token, background);
    const found = await resolve(token, true);
    if (isErr(found)) return found;
    if (!found.value) return unauthenticated();
    if (!namesAccount(account, found.value.id)) {
      return err(failure("CONFLICT", "authn: request refused, the session belongs to another account than the one the page was loaded for", { details: { reason: OTHER_ACCOUNT_REASON }, hint: "reload the page" }));
    }
    if (background || authn.resolveWithoutActivity === undefined) return found;
    const counted = await authn.resolve(token);
    return isErr(counted) || counted.value ? counted : unauthenticated();
  };
  return {
    identifyUser: async (ctx: Context) => {
      const found = tokenOf(ctx);
      if (!found) return expectedAccount(ctx.headers) === undefined ? ok(ctx) : ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      if (found.refused !== undefined) return ctx.fail("FORBIDDEN", found.refused);
      const identity = await sessionOf(ctx, found.token);
      if (isErr(identity)) return ctx.fail(identity.error);
      return ok(identity.value ? { ...ctx, token: found.token, identity: identity.value } : ctx);
    },
    requireUser: async (ctx: Context) => {
      const found = tokenOf(ctx);
      if (!found) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      if (found.refused !== undefined) return ctx.fail("FORBIDDEN", found.refused);
      const identity = await sessionOf(ctx, found.token);
      if (isErr(identity)) return ctx.fail(identity.error);
      if (!identity.value) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      return ok({ ...ctx, token: found.token, identity: identity.value });
    },
    loadIdentity: async (ctx: Context) => {
      if (!ctx.identity) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      return ok({ ...ctx, result: ctx.identity });
    },
    logout: async (ctx: Context) => {
      if (!ctx.token) return ctx.fail("UNAUTHENTICATED", NOT_AUTHENTICATED);
      const result = await authn.logout(ctx.token);
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, responseHeaders: { "set-cookie": clearedSessionCookie(cookie()) }, result: { ok: true } });
    },
  };
}

const IDENTITY_SCHEMA = { type: "object", properties: { id: { type: "string" }, claims: { type: "object", additionalProperties: true } }, required: ["id", "claims"] };
const CROSS_ORIGIN = "a state-changing request authenticated by the session cookie is not from the same origin";
const OTHER_ACCOUNT = "the session belongs to another account than the one the request names";

/** The `describe` entries of the steps `sessionSteps` builds. */
export const sessionStepDescriptions: Readonly<Record<keyof SessionSteps, StepDescription>> = {
  identifyUser: { effect: "read", summary: `Identify the caller if a valid token is present; a state-changing request authenticated by the session cookie must come from the same origin, and with ${ACCOUNT_HEADER} a session of that account`, reads: [], writes: ["token?", "identity?"], security: "optional", errors: { 401: `no valid session, although the request names an account with ${ACCOUNT_HEADER}`, 403: CROSS_ORIGIN, 409: OTHER_ACCOUNT } },
  requireUser: { effect: "read", summary: `Require a valid session; a state-changing request authenticated by the session cookie must come from the same origin, and with ${ACCOUNT_HEADER} a session of that account`, reads: [], writes: ["token", "identity"], security: "required", errors: { 401: "not authenticated", 403: CROSS_ORIGIN, 409: OTHER_ACCOUNT } },
  loadIdentity: { effect: "none", summary: "Current identity", reads: ["identity"], writes: ["result"], output: IDENTITY_SCHEMA, errors: { 401: "not authenticated" } },
  logout: { effect: "write", summary: "End the current session and remove the session cookie", reads: ["token"], writes: ["responseHeaders", "result"], output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }, errors: { 401: "not authenticated" } },
};
