import { randomBytes } from "node:crypto";
import type { Authn, AuthnError, Identity, Session } from "@michaelthielemann/kestrel-contracts/authn";
import { checkPasswordHash, hashPassword, malformedHashError, verifyParsedPassword, type ParsedPasswordHash } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { requestToken, SECURE_SESSION_COOKIE, type SessionCookieOptions } from "@michaelthielemann/kestrel-contracts/helpers/session";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok, type Result } from "@michaelthielemann/kestrel/result";

export { hashPassword, verifyPassword, verifyPasswordAsync } from "@michaelthielemann/kestrel-contracts/helpers/password";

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

function configuredHash(config: Config, logger: Logger | undefined): { hash: ParsedPasswordHash; usable: boolean } {
  const checked = checkPasswordHash(config.passwordHash);
  if (checked.ok) return { hash: checked.hash, usable: true };
  if (checked.kind === "malformed") throw malformedHashError("authn/single", checked.reason);
  if (logger) logWarn(logger, `authn/single: passwordHash checks no password (${checked.reason}); set it again with hashPassword()`);
  const dummy = checkPasswordHash(hashPassword(randomBytes(16).toString("hex")));
  if (!dummy.ok) throw new Error("authn/single: could not make a throwaway hash");
  return { hash: dummy.hash, usable: false };
}

export const TOKEN_COOKIE = SECURE_SESSION_COOKIE;

export function tokenFromHeaders(headers: Record<string, string>): string | undefined {
  return requestToken(headers)?.token;
}

export function createAuthnSingle(config: Config, now: () => number = Date.now, logger?: Logger): AuthnSingle {
  const { hash, usable } = configuredHash(config, logger);
  const sessions = new Map<string, number>();
  const identity = (): Identity => ({ id: config.username, claims: { roles: [...config.roles] } });

  return {
    sessionCookie: { maxAgeSeconds: config.sessionTtlSeconds, secure: config.secureCookie ?? true },
    async login(credentials): Promise<Result<Session | null, AuthnError>> {
      const { username, password } = credentials;
      const matches = await verifyParsedPassword(typeof password === "string" ? password : "", hash);
      if (!usable || username !== config.username || typeof password !== "string" || !matches) return ok(null);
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
