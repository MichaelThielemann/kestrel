import { randomBytes } from "node:crypto";
import type { Authn, AuthnError, Identity, Session } from "@michaelthielemann/kestrel-contracts/authn";
import {
  isLongerThan,
  SIGN_IN_NAME_MAX_LENGTH,
  tooLongSentence,
} from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import {
  checkPasswordHash,
  malformedHashError,
  verifyParsedPassword,
  type ParsedPasswordHash,
} from "@michaelthielemann/kestrel-contracts/helpers/password";
import {
  requestToken,
  SECURE_SESSION_COOKIE,
  type SessionCookieOptions,
} from "@michaelthielemann/kestrel-contracts/helpers/session";
import { ok, type Result } from "@michaelthielemann/kestrel/result";

export {
  hashPassword,
  verifyPassword,
  verifyPasswordAsync,
} from "@michaelthielemann/kestrel-contracts/helpers/password";

export interface Config {
  username: string;
  passwordHash: string;
  sessionTtlSeconds: number;
  secureCookie?: boolean | undefined;
  roles: string[];
}

export interface AuthnSingle extends Authn {
  readonly sessionCookie: SessionCookieOptions;
  /** The identity of the one configured user when `id` names it, else `null`. */
  actorIdentity(id: string): Promise<Result<Identity | null, AuthnError>>;
}

function configuredHash(config: Config): ParsedPasswordHash {
  const checked = checkPasswordHash(config.passwordHash);
  if (checked.ok) return checked.hash;
  if (checked.kind === "malformed") throw malformedHashError("authn/single", checked.reason);
  throw new Error(
    `authn/single: passwordHash checks no password (${checked.reason}); set it again with hashPassword()`,
  );
}

function checkConfiguredName(username: string): void {
  if (isLongerThan(username, SIGN_IN_NAME_MAX_LENGTH))
    throw new Error(
      `authn/single: username ${tooLongSentence(username, SIGN_IN_NAME_MAX_LENGTH)} at a sign-in, so nobody could sign in; shorten it in the configuration`,
    );
}

export const TOKEN_COOKIE = SECURE_SESSION_COOKIE;

export function tokenFromHeaders(headers: Record<string, string>): string | undefined {
  return requestToken(headers)?.token;
}

export function createAuthnSingle(config: Config, now: () => number = Date.now): AuthnSingle {
  checkConfiguredName(config.username);
  const hash = configuredHash(config);
  const sessions = new Map<string, number>();
  const identity = (): Identity => ({ id: config.username, claims: { roles: [...config.roles] } });

  return {
    sessionCookie: { maxAgeSeconds: config.sessionTtlSeconds, secure: config.secureCookie ?? true },
    async login(credentials): Promise<Result<Session | null, AuthnError>> {
      const { username, password } = credentials;
      const matches = await verifyParsedPassword(typeof password === "string" ? password : "", hash);
      if (username !== config.username || typeof password !== "string" || !matches) return ok(null);
      const token = randomBytes(32).toString("base64url");
      sessions.set(token, now() + config.sessionTtlSeconds * 1000);
      return ok({ token, identity: identity() });
    },
    async resolve(token): Promise<Result<Identity | null, AuthnError>> {
      const expiresAt = sessions.get(token);
      if (expiresAt === undefined) return ok(null);
      if (expiresAt <= now()) {
        sessions.delete(token);
        return ok(null);
      }
      return ok(identity());
    },
    async actorIdentity(id): Promise<Result<Identity | null, AuthnError>> {
      return ok(id === config.username ? identity() : null);
    },
    async logout(token): Promise<Result<void, AuthnError>> {
      sessions.delete(token);
      return ok();
    },
  };
}
