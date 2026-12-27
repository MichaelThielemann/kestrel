import { createHash } from "node:crypto";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { SESSIONS, type AuthnMultiError } from "./shared.ts";

/** The handle a session is stored and listed under: a digest of its token, which cannot sign in. */
export function sessionId(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

export interface SessionRow extends Document {
  userId: string;
  expiresAt: number;
  authTime?: number | null;
  lastSeenAt?: number | null;
}

/** One live session of a user, as the user sees it: when it began, when it last made a request, and whether it is the one asking. */
export interface OwnSession {
  /** An opaque handle for `endSession`, derived from the session but unable to sign in. */
  id: string;
  /** When the session began, derived as the end of its fixed lifetime minus `sessionTtlSeconds` and never later than now; it is not stored, so it moves when `sessionTtlSeconds` changes. */
  createdAt: number;
  /** The time of its last request; `null` while `idleTimeoutSeconds` is not set, because nothing then records it. */
  lastSeenAt: number | null;
  current: boolean;
}

interface OwnSessionsDeps {
  db: Persistence;
  now: () => number;
  sessionTtlSeconds: number;
  ended: (session: SessionRow, at: number) => boolean;
}

export interface OwnSessions {
  list: (userId: string, currentToken: string) => Promise<Result<OwnSession[], AuthnMultiError>>;
  end: (userId: string, handle: string) => Promise<Result<void, AuthnMultiError>>;
  endOthers: (userId: string, currentToken: string) => Promise<Result<number, AuthnMultiError>>;
}

/** Lists and ends the sessions of one user; every query names the user, so a handle of another user's session matches nothing. */
export function ownSessions({ db, now, sessionTtlSeconds, ended }: OwnSessionsDeps): OwnSessions {
  const collection = SESSIONS;
  return {
    list: async (userId, currentToken) => {
      const found = await db.findMany<SessionRow>(collection, { userId });
      if (isErr(found)) return found;
      const at = now();
      const currentId = sessionId(currentToken);
      const sessions = found.value.items
        .filter((row) => !ended(row, at))
        .map((row) => ({
          id: row.id,
          createdAt: Math.min(row.expiresAt - sessionTtlSeconds * 1000, at),
          lastSeenAt: typeof row.lastSeenAt === "number" ? row.lastSeenAt : null,
          current: row.id === currentId,
        }));
      return ok(sessions.sort((a, b) => b.createdAt - a.createdAt));
    },
    end: async (userId, handle) => {
      const removed = await db.deleteMany(collection, { id: handle, userId });
      if (isErr(removed)) return removed;
      if (removed.value === 0) return err(failure("NOT_FOUND", "authn/multi: no such session"));
      return ok();
    },
    endOthers: async (userId, currentToken) => {
      const removed = await db.deleteMany(collection, { userId, id: { ne: sessionId(currentToken) } });
      if (isErr(removed)) return removed;
      return ok(removed.value);
    },
  };
}
