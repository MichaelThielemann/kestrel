import { dropRecoveryEvents, pendingRecoveryEvent, RECOVERY_EVENT_FIELDS } from "@michaelthielemann/kestrel-contracts/helpers/events.recovery";
import { createHash, randomBytes } from "node:crypto";
import type { Authn, AuthnError, Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { customFailure, err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence, Schema } from "@michaelthielemann/kestrel-contracts/persistence2";
import { checkPasswordHash, hashPassword, hashPasswordAsync, malformedHashError, SCRYPT2_PARAMS, verifyParsedPassword, weakerThan, type ParsedPasswordHash, type PasswordHashFormat } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { requestToken, type SessionCookieOptions } from "@michaelthielemann/kestrel-contracts/helpers/session";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { textLength } from "@michaelthielemann/kestrel-contracts/helpers/field-bounds";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { tooLongSentence } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { canonicalName, foldName, storedNames } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import { correctNames } from "./corrections.ts";
import { checkRoles, checkUsername, isNameConflict, longName, longRole, pickUser, usernameTaken } from "./names.ts";
import { ownSessions, sessionId, type OwnSession, type SessionRow } from "./sessions.ts";
import { SESSIONS, type AuthnMultiError } from "./shared.ts";
import type { AuthnReason } from "./reasons.ts";
export { AUTHN_REASONS, type AuthnReason } from "./reasons.ts";

export { sessionId, SESSIONS, type AuthnMultiError, type OwnSession };

export { hashPassword, verifyPassword, verifyPasswordAsync } from "@michaelthielemann/kestrel-contracts/helpers/password";

export const USERS = "authn_users";
/** The schema of {@link USERS}; `username` and `usernameKey` are unique. */
export const USERS_SCHEMA: Schema = { username: { type: "string", unique: true }, usernameKey: { type: "string", unique: true }, passwordHash: "string", roles: "json", active: "boolean", createdAt: "number" };
/** One row per applied `recovery` value, keyed by a digest of its name and hash, so a restart with the same value changes nothing. */
export const RECOVERIES = "authn_recoveries";

export interface Config {
  identifier: "username" | "email";
  minPasswordLength: number;
  sessionTtlSeconds: number;
  idleTimeoutSeconds?: number | undefined;
  secureCookie?: boolean | undefined;
  adminPermission: string;
  bootstrap?: { username: string; passwordHash: string; roles: string[] } | undefined;
  /** Sets `passwordHash` on the existing account named `username` and ends its sessions, once per value, at the start after it is set. The module reports a boot warning while it is set. */
  recovery?: { username: string; passwordHash: string } | undefined;
  hashFormat?: PasswordHashFormat | undefined;
}

export interface User extends Document {
  username: string;
  /** `username` trimmed, in Unicode NFC and in lower case; unique, so two names that differ only in those respects cannot both be stored. */
  usernameKey: string;
  passwordHash: string;
  roles: string[];
  active: boolean;
  createdAt: number;
}

export interface PublicUser {
  id: string;
  username: string;
  roles: string[];
  active: boolean;
  createdAt: number;
}

interface RecoveryRow extends Document {
  appliedAt: number;
}

/** How long a session has left: until its fixed end, and until its idle limit when one is configured. */
export interface SessionTimes {
  remainingSeconds: number;
  idleTimeoutSeconds: number | null;
  idleRemainingSeconds: number | null;
}

/** The least time between two writes of a session's `lastSeenAt`. */
export const ACTIVITY_WRITE_INTERVAL_MS = 60_000;


export const LAST_ADMIN_STATUS = 409;

function parsedDummy(stored: string): ParsedPasswordHash {
  const checked = checkPasswordHash(stored);
  if (!checked.ok) throw new Error(`authn/multi: could not hash the throwaway password used at sign-in: ${checked.reason}`);
  return checked.hash;
}

const DUMMY_HASH = parsedDummy(hashPassword(randomBytes(16).toString("hex"), { format: "scrypt" }));

const TOKEN_DIGEST = /^[A-Za-z0-9_-]{43}$/;

export function tokenFromHeaders(headers: Record<string, string>): string | undefined {
  return requestToken(headers)?.token;
}

export interface UserPatch {
  username?: string;
  roles?: string[];
}

/** A user as a file to import names it: its id on the target, name and roles, and optionally whether it is active. */
export interface ImportedUser {
  id: string;
  username: string;
  roles: string[];
  active?: boolean;
}

export interface AuthnMulti extends Authn {
  readonly sessionCookie: SessionCookieOptions;
  /** The credential field that names the user: `username` or `email`. */
  readonly identifier: "username" | "email";
  createUser(input: { username: string; password: string; roles?: string[] }): Promise<Result<PublicUser, AuthnMultiError>>;
  listUsers(): Promise<Result<PublicUser[], AuthnMultiError>>;
  getUser(id: string): Promise<Result<PublicUser | null, AuthnMultiError>>;
  updateUser(id: string, patch: UserPatch): Promise<Result<PublicUser, AuthnMultiError>>;
  deleteUser(id: string): Promise<Result<void, AuthnMultiError>>;
  setPassword(id: string, password: string): Promise<Result<void, AuthnMultiError>>;
  changePassword(id: string, current: string, next: string, keepToken?: string): Promise<Result<void, AuthnMultiError>>;
  setActive(id: string, active: boolean): Promise<Result<void, AuthnMultiError>>;
  cleanupSessions(): Promise<Result<number, AuthnMultiError>>;
  /** Ends every session of the user; a user without one is fine. */
  endSessions(userId: string): Promise<Result<void, AuthnMultiError>>;
  /** The live sessions of the user, newest first, with the one named by `currentToken` marked. */
  listSessions(userId: string, currentToken: string): Promise<Result<OwnSession[], AuthnMultiError>>;
  /** Ends the user's live session named by `handle`; `NOT_FOUND` when there is none. */
  endSession(userId: string, handle: string): Promise<Result<void, AuthnMultiError>>;
  /** Ends every session of the user but the one named by `currentToken`; answers how many it ended. */
  endOtherSessions(userId: string, currentToken: string): Promise<Result<number, AuthnMultiError>>;
  /** Whether the session's password was last checked within `maxAgeSeconds`; `false` for an unknown session. */
  recentlyAuthenticated(token: string, maxAgeSeconds: number): Promise<Result<boolean, AuthnMultiError>>;
  /** Checks the password of the session's user and, when it matches, marks the session as authenticated now. */
  confirmPassword(token: string, password: string): Promise<Result<boolean, AuthnMultiError>>;
  /** The identity of the user `id` with its current claims; `null` for an unknown or deactivated account. */
  actorIdentity(id: string): Promise<Result<Identity | null, AuthnMultiError>>;
  /** Creates `user` under its given id, deactivated and with a password nobody knows. `CONFLICT` with `details.reason` `"exists"` when the id is taken, `"username"` when another account holds the name. */
  importUser(user: ImportedUser): Promise<Result<PublicUser, AuthnMultiError>>;
  /** Compares `user` with the stored account of the same id, else with the one whose name matches corrected and ignoring letter case; writes nothing. */
  planImport(user: ImportedUser): Promise<Result<ImportCheck, AuthnMultiError>>;
  /** `resolve` for a request that is no activity, such as a background poll: it checks the fixed end and the idle limit alike but never moves the idle clock on. */
  resolveWithoutActivity(token: string): Promise<Result<Identity | null, AuthnError>>;
  /** The remaining lifetime of a live session, read without counting as activity; `null` for an unknown or ended one. */
  sessionTimes(token: string): Promise<Result<SessionTimes | null, AuthnMultiError>>;
}

function publicUser(user: User): PublicUser {
  return { id: user.id, username: user.username, roles: user.roles, active: user.active, createdAt: user.createdAt };
}

function isTransient(error: KestrelError<"CONFLICT" | "NOT_FOUND" | "TRANSIENT">): error is AuthnError {
  return error.code === "TRANSIENT";
}

function transientOnly(error: KestrelError<"CONFLICT" | "NOT_FOUND" | "TRANSIENT">): AuthnError {
  if (!isTransient(error)) throw new Error(`authn/multi: unexpected persistence error ${error.code}: ${error.message}`);
  return error;
}

function checkPassword(config: Config, password: string): Result<void, KestrelError<"VALIDATION">> {
  return textLength(password) < config.minPasswordLength ? err(failure("VALIDATION", `authn/multi: password must have at least ${config.minPasswordLength} characters`)) : ok();
}

function recoveryDigest(username: string, passwordHash: string): string {
  return createHash("sha256").update(`authn/multi recovery\0${username}\0${passwordHash}`).digest("base64url");
}

function sameRoles(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((role, i) => role === b[i]);
}

function sameAccount(stored: User, entry: ImportedUser): boolean {
  const roles = (list: readonly string[]): string[] => [...new Set(correctNames(list))].sort();
  return (stored.username === entry.username || stored.username === correctName(entry.username).value) && sameRoles(roles(stored.roles), roles(entry.roles)) && (entry.active === undefined || entry.active === stored.active);
}

function checkImported(user: ImportedUser): Result<{ username: string; roles: string[] }, KestrelError<"VALIDATION">> {
  if (!isGeneratedId(user.id)) return err(failure("VALIDATION", "authn/multi: an imported user's id must be a lower-case UUID"));
  const username = correctName(user.username).value;
  const nameCheck = checkUsername(username);
  if (isErr(nameCheck)) return nameCheck;
  const roles = correctNames(user.roles);
  const rolesCheck = checkRoles(roles);
  return isErr(rolesCheck) ? rolesCheck : ok({ username, roles });
}

export async function createAuthnMulti(config: Config, db: Persistence, now: () => number = Date.now, authz?: Authz, logger?: Logger): Promise<AuthnMulti> {
  const usersReady = await db.ensureCollection(USERS, USERS_SCHEMA);
  if (isErr(usersReady)) throw new Error(`authn/multi: setup failed: ${usersReady.error.message}`);
  const sessionsReady = await db.ensureCollection(SESSIONS, { userId: "string", expiresAt: "number", authTime: "number", lastSeenAt: "number" }, { indexes: [["userId"]] });
  if (isErr(sessionsReady)) throw new Error(`authn/multi: setup failed: ${sessionsReady.error.message}`);
  const recoveriesReady = await db.ensureCollection(RECOVERIES, { appliedAt: "number", ...RECOVERY_EVENT_FIELDS });
  if (isErr(recoveriesReady)) throw new Error(`authn/multi: setup failed: ${recoveriesReady.error.message}`);
  const stored = await db.findMany<SessionRow>(SESSIONS, {});
  if (isErr(stored)) throw new Error(`authn/multi: setup failed: ${stored.error.message}`);
  const plain = stored.value.items.filter((row) => !TOKEN_DIGEST.test(row.id)).map((row) => row.id);
  if (plain.length > 0) {
    const dropped = await db.deleteMany(SESSIONS, { id: { in: plain } });
    if (isErr(dropped)) throw new Error(`authn/multi: setup failed: ${dropped.error.message}`);
  }

  const identity = (user: User): Identity => ({ id: user.id, claims: { username: user.username, roles: user.roles } });
  const userById = async (id: string): Promise<Result<User, AuthnMultiError>> => {
    const found = await db.findOne<User>(USERS, { id });
    if (isErr(found)) return found;
    if (!found.value) return err(failure("NOT_FOUND", `authn/multi: user ${id} does not exist`));
    return ok(found.value);
  };

  const format = config.hashFormat ?? "scrypt2";
  const strongDummy = format === "scrypt2" ? parsedDummy(await hashPasswordAsync(randomBytes(16).toString("hex"), { format })) : undefined;
  const warned = new Set<string>();
  const storedHash = (user: User): ParsedPasswordHash | undefined => {
    const checked = checkPasswordHash(user.passwordHash);
    if (checked.ok) return checked.hash;
    if (logger && !warned.has(user.id)) {
      warned.add(user.id);
      logWarn(logger, `authn/multi: the password hash stored for user ${user.id} checks no password (${checked.reason}); set a new password for this user`);
    }
    return undefined;
  };
  const checkSignIn = async (password: string, user: User | null): Promise<{ matches: boolean; rehash?: string | undefined }> => {
    const hash = user ? storedHash(user) : undefined;
    if (strongDummy === undefined) return { matches: (await verifyParsedPassword(password, hash ?? DUMMY_HASH)) && hash !== undefined };
    const legacy = hash?.format === "scrypt" ? hash : undefined;
    const strong = hash?.format === "scrypt2" ? hash : undefined;
    const legacyMatches = await verifyParsedPassword(password, legacy ?? DUMMY_HASH);
    if (legacy !== undefined && legacyMatches) return { matches: true, rehash: await hashPasswordAsync(password, { format }) };
    const strongMatches = await verifyParsedPassword(password, strong ?? strongDummy);
    if (strong === undefined || !strongMatches) return { matches: false };
    return { matches: true, rehash: weakerThan(strong, SCRYPT2_PARAMS) ? await hashPasswordAsync(password, { format }) : undefined };
  };
  const storeRehash = async (user: User, rehash: string | undefined): Promise<void> => {
    if (rehash === undefined) return;
    const stored = await db.updateMany<User>(USERS, { id: user.id, passwordHash: user.passwordHash }, { passwordHash: rehash });
    if (isErr(stored) && logger) logWarn(logger, `authn/multi: could not store the rehashed password of user ${user.id} (${stored.error.code}: ${stored.error.message}); the next successful login tries again`);
  };

  const isAdmin = async (user: User): Promise<Result<boolean, AuthnMultiError>> => {
    if (!authz || !user.active) return ok(false);
    const allowed = await authz.can(identity(user), config.adminPermission);
    if (isErr(allowed)) return allowed;
    return ok(allowed.value);
  };

  const guardLastAdmin = async (user: User, next: { roles: string[]; active: boolean }): Promise<Result<void, AuthnMultiError>> => {
    const was = await isAdmin(user);
    if (isErr(was)) return was;
    if (!was.value) return ok();
    const stays = await isAdmin({ ...user, ...next });
    if (isErr(stays)) return stays;
    if (stays.value) return ok();
    const active = await db.findMany<User>(USERS, { active: true });
    if (isErr(active)) return active;
    for (const other of active.value.items) {
      if (other.id === user.id) continue;
      const admin = await isAdmin(other);
      if (isErr(admin)) return admin;
      if (admin.value) return ok();
    }
    return err(customFailure("LAST_ADMIN", LAST_ADMIN_STATUS, `authn/multi: "${user.username}" is the last active user with "${config.adminPermission}"`));
  };

  const nameConflict = async (username: string, ownId?: string): Promise<Result<KestrelError<"CONFLICT"> | null, AuthnMultiError>> => {
    const all = await db.findMany<User>(USERS, {});
    if (isErr(all)) return all;
    const folded = foldName(username);
    const other = all.value.items.find((user) => user.id !== ownId && foldName(user.username) === folded);
    if (!other) return ok(null);
    return ok(usernameTaken(other.username === username ? `authn/multi: user "${username}" already exists` : `authn/multi: user "${username}" already exists as "${other.username}"; names are compared trimmed, in Unicode NFC and ignoring letter case`));
  };

  const createUser: AuthnMulti["createUser"] = async ({ username: entered, password, roles: enteredRoles = [] }) => {
    const username = correctName(entered).value;
    const roles = correctNames(enteredRoles);
    const nameCheck = checkUsername(username);
    if (isErr(nameCheck)) return nameCheck;
    const rolesCheck = checkRoles(roles);
    if (isErr(rolesCheck)) return rolesCheck;
    const passwordCheck = checkPassword(config, password);
    if (isErr(passwordCheck)) return passwordCheck;
    const taken = await nameConflict(username);
    if (isErr(taken)) return taken;
    if (taken.value) return err(taken.value);
    const created = await db.createOne<User>(USERS, { username, usernameKey: foldName(username), passwordHash: await hashPasswordAsync(password, { format }), roles, active: true, createdAt: now() });
    if (isErr(created)) return isNameConflict(created.error) ? err(usernameTaken(`authn/multi: user "${username}" already exists`)) : created;
    return ok(publicUser(created.value));
  };

  const recover = async (recovery: { username: string; passwordHash: string }): Promise<void> => {
    const username = canonicalName(recovery.username);
    const checked = checkPasswordHash(recovery.passwordHash);
    if (!checked.ok && checked.kind === "malformed") throw malformedHashError("authn/multi", `recovery: ${checked.reason}`);
    if (!checked.ok) {
      if (logger) logWarn(logger, `authn/multi: recovery.passwordHash checks no password (${checked.reason}); nothing was changed; set it again with hashPassword()`);
      return;
    }
    const id = recoveryDigest(username, recovery.passwordHash);
    const applied = await db.findOne<RecoveryRow>(RECOVERIES, { id });
    if (isErr(applied)) throw new Error(`authn/multi: setup failed: ${applied.error.message}`);
    if (applied.value) {
      if (logger) logger.info(`authn/multi: recovery for account "${username}" was applied at ${new Date(applied.value.appliedAt).toISOString()}; it applies again only with another passwordHash`);
      return;
    }
    const names = storedNames(recovery.username);
    const found = await db.findMany<User>(USERS, { username: { in: names } });
    if (isErr(found)) throw new Error(`authn/multi: setup failed: ${found.error.message}`);
    const user = names.flatMap((name) => found.value.items.filter((one) => one.username === name))[0];
    if (!user) {
      if (logger) logWarn(logger, `authn/multi: recovery names no account "${username}" (names match as stored, letter case included); recovery creates no account, so nothing was changed`);
      return;
    }
    const updated = await db.updateOne<User>(USERS, user.id, { passwordHash: recovery.passwordHash });
    if (isErr(updated)) throw new Error(`authn/multi: setup failed: ${updated.error.message}`);
    const ended = await db.deleteMany(SESSIONS, { userId: user.id });
    if (isErr(ended)) throw new Error(`authn/multi: setup failed: ${ended.error.message}`);
    const marked = await db.createOne<RecoveryRow>(RECOVERIES, { id, appliedAt: now(), ...pendingRecoveryEvent(user.id) });
    if (isErr(marked) && marked.error.code !== "CONFLICT") throw new Error(`authn/multi: setup failed: ${marked.error.message}`);
    if (logger) logWarn(logger, `authn/multi: recovery set a new password for account "${user.username}" and ended its sessions`, { userId: user.id });
    if (logger && !user.active) logWarn(logger, `authn/multi: account "${user.username}" is deactivated; recovery does not activate it`, { userId: user.id });
  };

  if (config.bootstrap) {
    const userCount = await db.count(USERS, {});
    if (isErr(userCount)) throw new Error(`authn/multi: setup failed: ${userCount.error.message}`);
    const checked = userCount.value === 0 ? checkPasswordHash(config.bootstrap.passwordHash) : undefined;
    if (checked && !checked.ok && checked.kind === "malformed") throw malformedHashError("authn/multi", checked.reason);
    if (checked && !checked.ok) throw new Error(`authn/multi: bootstrap.passwordHash checks no password (${checked.reason}); set it again with hashPassword()`);
    if (checked?.ok) {
      const username = correctName(config.bootstrap.username).value;
      if (username === "") throw new Error("authn/multi: nothing is left of bootstrap.username without control characters and white space at its edges, so no first account can be created; set it to the name of the account");
      const roles = correctNames(config.bootstrap.roles);
      const long = longName(username) ?? longRole(roles);
      if (long !== undefined) throw new Error(`authn/multi: bootstrap.${long.field} ${tooLongSentence(long.text, long.limit)}, so no first account can be created; shorten it in the configuration`);
      const created = await db.createOne<User>(USERS, { username, usernameKey: foldName(username), passwordHash: config.bootstrap.passwordHash, roles, active: true, createdAt: now() });
      if (isErr(created)) throw new Error(`authn/multi: setup failed: ${created.error.message}`);
    }
  }

  if (config.recovery) await recover(config.recovery);

  if (authz && logger) {
    const active = await db.findMany<User>(USERS, { active: true });
    if (isErr(active)) throw new Error(`authn/multi: setup failed: ${active.error.message}`);
    let admins = 0;
    for (const candidate of active.value.items) {
      const admin = await isAdmin(candidate);
      if (isErr(admin)) throw new Error(`authn/multi: setup failed: ${admin.error.message}`);
      if (admin.value) admins += 1;
      if (admins > 1) break;
    }
    if (admins === 1) {
      logWarn(logger, `authn/multi: only one active account holds "${config.adminPermission}"; if its password or second factor is lost, user management, system and restore stay blocked. Create a second admin account to end this warning`);
    }
  }

  const idleMs = config.idleTimeoutSeconds === undefined ? undefined : config.idleTimeoutSeconds * 1000;
  const ended = (session: SessionRow, at: number): boolean => session.expiresAt <= at || (idleMs !== undefined && typeof session.lastSeenAt === "number" && session.lastSeenAt + idleMs <= at);
  const liveSession = async (id: string): Promise<Result<SessionRow | null, AuthnError>> => {
    const found = await db.findOne<SessionRow>(SESSIONS, { id });
    if (isErr(found)) return err(transientOnly(found.error));
    const session = found.value;
    if (!session) return ok(null);
    if (!ended(session, now())) return ok(session);
    const deleted = await db.deleteOne(SESSIONS, id);
    if (isErr(deleted)) return err(transientOnly(deleted.error));
    return ok(null);
  };
  const sessions = ownSessions({ db, now, sessionTtlSeconds: config.sessionTtlSeconds, ended });
  const resolveSession = async (token: string, activity: boolean): Promise<Result<Identity | null, AuthnError>> => {
    const id = sessionId(token);
    const sessionResult = await liveSession(id);
    if (isErr(sessionResult)) return sessionResult;
    const session = sessionResult.value;
    if (!session) return ok(null);
    const userResult = await db.findOne<User>(USERS, { id: session.userId });
    if (isErr(userResult)) return err(transientOnly(userResult.error));
    const user = userResult.value;
    if (!user || !user.active) return ok(null);
    if (idleMs !== undefined) {
      const at = now();
      const seen = typeof session.lastSeenAt === "number" ? session.lastSeenAt : undefined;
      if (seen === undefined || (activity && at - seen >= ACTIVITY_WRITE_INTERVAL_MS)) {
        const touched = await db.updateMany<SessionRow>(SESSIONS, { id }, { lastSeenAt: at });
        if (isErr(touched)) return err(transientOnly(touched.error));
      }
    }
    return ok(identity(user));
  };

  return {
    sessionCookie: { maxAgeSeconds: config.sessionTtlSeconds, secure: config.secureCookie ?? true },
    identifier: config.identifier,
    async login(credentials) {
      const username = credentials[config.identifier];
      const password = credentials.password;
      if (typeof username !== "string" || typeof password !== "string") return ok(null);
      const candidates = await db.findMany<User>(USERS, {});
      if (isErr(candidates)) return err(transientOnly(candidates.error));
      const found = pickUser(candidates.value.items, username);
      const user = found !== null && found.active ? found : null;
      const checked = await checkSignIn(password, user);
      if (user === null || !checked.matches) return ok(null);
      await storeRehash(user, checked.rehash);
      const token = randomBytes(32).toString("base64url");
      const at = now();
      const created = await db.createOne<SessionRow>(SESSIONS, { id: sessionId(token), userId: user.id, expiresAt: at + config.sessionTtlSeconds * 1000, authTime: at, ...(idleMs === undefined ? {} : { lastSeenAt: at }) });
      if (isErr(created)) return err(transientOnly(created.error));
      return ok({ token, identity: identity(user) });
    },
    resolve: (token) => resolveSession(token, true),
    resolveWithoutActivity: (token) => resolveSession(token, false),
    async sessionTimes(token) {
      const found = await liveSession(sessionId(token));
      if (isErr(found)) return found;
      const session = found.value;
      if (!session) return ok(null);
      const at = now();
      const seconds = (until: number): number => Math.max(0, Math.floor((until - at) / 1000));
      const idleEnd = idleMs === undefined ? undefined : (typeof session.lastSeenAt === "number" ? session.lastSeenAt : at) + idleMs;
      return ok({
        remainingSeconds: seconds(session.expiresAt),
        idleTimeoutSeconds: config.idleTimeoutSeconds ?? null,
        idleRemainingSeconds: idleEnd === undefined ? null : seconds(Math.min(idleEnd, session.expiresAt)),
      });
    },
    async logout(token) {
      const deleted = await db.deleteOne(SESSIONS, sessionId(token));
      if (isErr(deleted)) return err(transientOnly(deleted.error));
      return ok();
    },

    createUser,
    async listUsers() {
      const found = await db.findMany<User>(USERS, {}, { sort: { username: "asc" } });
      if (isErr(found)) return found;
      return ok(found.value.items.map(publicUser));
    },
    async getUser(id) {
      const found = await db.findOne<User>(USERS, { id });
      if (isErr(found)) return found;
      return ok(found.value ? publicUser(found.value) : null);
    },
    async updateUser(id, patch) {
      const found = await userById(id);
      if (isErr(found)) return found;
      const user = found.value;
      const wanted = patch.username === undefined ? user.username : correctName(patch.username).value;
      const wantedRoles = patch.roles === undefined ? user.roles : correctNames(patch.roles);
      const username = wanted === user.username ? undefined : wanted;
      const roles = sameRoles(wantedRoles, user.roles) ? undefined : wantedRoles;
      if (username !== undefined) {
        const nameCheck = checkUsername(username, user.username);
        if (isErr(nameCheck)) return nameCheck;
        const taken = await nameConflict(username, user.id);
        if (isErr(taken)) return taken;
        if (taken.value) return err(taken.value);
      }
      if (roles !== undefined) {
        const rolesCheck = checkRoles(roles, user.roles);
        if (isErr(rolesCheck)) return rolesCheck;
        const guarded = await guardLastAdmin(user, { roles, active: user.active });
        if (isErr(guarded)) return guarded;
      }
      if (username === undefined && roles === undefined) return ok(publicUser(user));
      const updated = await db.updateOne<User>(USERS, id, { ...(username === undefined ? {} : { username, usernameKey: foldName(username) }), ...(roles === undefined ? {} : { roles }) });
      if (isErr(updated)) return isNameConflict(updated.error) ? err(usernameTaken(`authn/multi: user "${username ?? user.username}" already exists`)) : updated;
      if (roles !== undefined) {
        const cleared = await db.deleteMany(SESSIONS, { userId: id });
        if (isErr(cleared)) return cleared;
      }
      return ok(publicUser(updated.value));
    },
    async deleteUser(id) {
      const found = await userById(id);
      if (isErr(found)) return found;
      const guarded = await guardLastAdmin(found.value, { roles: [], active: false });
      if (isErr(guarded)) return guarded;
      const cleared = await db.deleteMany(SESSIONS, { userId: id });
      if (isErr(cleared)) return cleared;
      const unsent = await dropRecoveryEvents(db, RECOVERIES, id);
      if (isErr(unsent)) return unsent;
      const deleted = await db.deleteOne(USERS, id);
      if (isErr(deleted)) return deleted;
      return ok();
    },
    async setPassword(id, password) {
      const user = await userById(id);
      if (isErr(user)) return user;
      const passwordCheck = checkPassword(config, password);
      if (isErr(passwordCheck)) return passwordCheck;
      const updated = await db.updateOne<User>(USERS, id, { passwordHash: await hashPasswordAsync(password, { format }) });
      if (isErr(updated)) return updated;
      const cleared = await db.deleteMany(SESSIONS, { userId: id });
      if (isErr(cleared)) return cleared;
      return ok();
    },
    async changePassword(id, current, next, keepToken) {
      const user = await userById(id);
      if (isErr(user)) return user;
      const hash = storedHash(user.value);
      if (hash === undefined || !(await verifyParsedPassword(current, hash))) return err(failure("VALIDATION", "authn/multi: current password is wrong", { details: { field: "current" } }));
      const passwordCheck = checkPassword(config, next);
      if (isErr(passwordCheck)) return passwordCheck;
      const updated = await db.updateOne<User>(USERS, id, { passwordHash: await hashPasswordAsync(next, { format }) });
      if (isErr(updated)) return updated;
      const cleared = await db.deleteMany(SESSIONS, keepToken === undefined ? { userId: id } : { userId: id, id: { ne: sessionId(keepToken) } });
      if (isErr(cleared)) return cleared;
      if (keepToken !== undefined) {
        const refreshed = await db.updateMany<SessionRow>(SESSIONS, { id: sessionId(keepToken) }, { authTime: now() });
        if (isErr(refreshed)) return refreshed;
      }
      return ok();
    },
    async setActive(id, active) {
      const user = await userById(id);
      if (isErr(user)) return user;
      if (!active) {
        const guarded = await guardLastAdmin(user.value, { roles: user.value.roles, active });
        if (isErr(guarded)) return guarded;
      }
      const updated = await db.updateOne<User>(USERS, id, { active });
      if (isErr(updated)) return updated;
      if (!active) {
        const cleared = await db.deleteMany(SESSIONS, { userId: id });
        if (isErr(cleared)) return cleared;
      }
      return ok();
    },
    async cleanupSessions() {
      const at = now();
      const removed = await db.deleteMany(SESSIONS, { expiresAt: { lte: at } });
      if (isErr(removed)) return removed;
      if (idleMs === undefined) return ok(removed.value);
      const idle = await db.deleteMany(SESSIONS, { lastSeenAt: { lte: at - idleMs } });
      if (isErr(idle)) return idle;
      return ok(removed.value + idle.value);
    },
    async endSessions(userId) {
      const cleared = await db.deleteMany(SESSIONS, { userId });
      if (isErr(cleared)) return cleared;
      return ok();
    },
    listSessions: sessions.list,
    endSession: sessions.end,
    endOtherSessions: sessions.endOthers,
    async recentlyAuthenticated(token, maxAgeSeconds) {
      const found = await db.findOne<SessionRow>(SESSIONS, { id: sessionId(token) });
      if (isErr(found)) return found;
      const authTime = found.value?.authTime;
      return ok(typeof authTime === "number" && now() - authTime <= maxAgeSeconds * 1000);
    },
    async actorIdentity(id) {
      const found = await db.findOne<User>(USERS, { id });
      if (isErr(found)) return found;
      return ok(found.value && found.value.active ? identity(found.value) : null);
    },
    async importUser(user) {
      const checked = checkImported(user);
      if (isErr(checked)) return checked;
      const { username, roles } = checked.value;
      const byId = await db.findOne<User>(USERS, { id: user.id });
      if (isErr(byId)) return byId;
      if (byId.value) return err(failure("CONFLICT", `authn/multi: user ${user.id} already exists`, { details: { reason: "exists" satisfies AuthnReason } }));
      const byName = await db.findOne<User>(USERS, { usernameKey: foldName(username) });
      if (isErr(byName)) return byName;
      if (byName.value) return err(failure("CONFLICT", byName.value.username === username ? `authn/multi: user "${username}" already exists` : `authn/multi: user "${username}" already exists as "${byName.value.username}"`, { details: { reason: "username" satisfies AuthnReason } }));
      const passwordHash = await hashPasswordAsync(randomBytes(32).toString("base64url"), { format });
      const created = await db.createOne<User>(USERS, { id: user.id, username, usernameKey: foldName(username), passwordHash, roles, active: false, createdAt: now() });
      if (isErr(created)) return created.error.code === "CONFLICT" ? err(failure("CONFLICT", `authn/multi: user "${username}" already exists`, { details: { reason: (isNameConflict(created.error) ? "username" : "exists") satisfies AuthnReason } })) : created;
      return ok(publicUser(created.value));
    },
    async planImport(user) {
      const checked = checkImported(user);
      if (isErr(checked)) return checked;
      const byId = await db.findOne<User>(USERS, { id: user.id });
      if (isErr(byId)) return byId;
      const byName = await db.findOne<User>(USERS, { usernameKey: foldName(checked.value.username) });
      if (isErr(byName)) return byName;
      if (byId.value && byName.value && byName.value.id !== byId.value.id) return ok({ status: "conflict", existingId: byId.value.id, reason: "username" });
      const stored = byId.value ?? byName.value;
      if (!stored) return ok({ status: "new" });
      return ok(sameAccount(stored, user) ? { status: "unchanged", existingId: stored.id } : { status: "changed", existingId: stored.id, reason: "differs" });
    },
    async confirmPassword(token, password) {
      const id = sessionId(token);
      const session = await db.findOne<SessionRow>(SESSIONS, { id });
      if (isErr(session)) return session;
      if (!session.value || ended(session.value, now())) return ok(false);
      const user = await db.findOne<User>(USERS, { id: session.value.userId });
      if (isErr(user)) return user;
      const usable = user.value !== null && user.value.active ? user.value : null;
      const checked = await checkSignIn(password, usable);
      if (usable === null || !checked.matches) return ok(false);
      await storeRehash(usable, checked.rehash);
      const updated = await db.updateOne<SessionRow>(SESSIONS, id, { authTime: now() });
      if (isErr(updated)) return updated;
      return ok(true);
    },
  };
}
