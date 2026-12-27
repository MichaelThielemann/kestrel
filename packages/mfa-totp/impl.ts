import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Authz, AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import {
  customFailure,
  err,
  failure,
  isErr,
  ok,
  type KestrelError,
  type Result,
} from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import {
  pendingRecoveryEvent,
  RECOVERY_EVENT_FIELDS,
} from "@michaelthielemann/kestrel-contracts/helpers/events.recovery";
import { checkPasswordHash, malformedHashError } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { canonicalName, storedNames } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";

export const FACTORS = "mfa_factors";
/** One row per applied `recovery` value, keyed by a digest of its name and hash, so a restart with the same value removes no factor set up since. */
export const RECOVERIES = "mfa_recoveries";

/** Who must have a second factor before signing in: everyone, nobody, or the accounts holding one of the permissions. */
export type Enforce = "all" | "none" | { permissions: string[] };

export interface Config {
  issuer: string;
  secretKey: string;
  /** Keys `secretKey` replaced; a secret or code stored under one of them still works, and a secret is sealed again under `secretKey` once its code passes. */
  previousSecretKeys?: string[] | undefined;
  enforce: Enforce;
  recoveryCodes: number;
  /** Wrong codes in a row after which the factor is locked. */
  maxFailures: number;
  /** How long the first lock lasts; each further one lasts twice as long, at most a day. */
  lockSeconds: number;
  /** Wrong codes in a row from known devices after which their path is locked; five times `maxFailures` when unset. */
  knownDeviceMaxFailures?: number | undefined;
  /** How long the lock of the known devices' path lasts; a day when unset. */
  knownDeviceLockSeconds?: number | undefined;
  /** Whether an account that never had a factor also needs an enrollment code, issued by a reset; it applies once some account has a confirmed factor. */
  requireEnrollmentCode: boolean;
}

interface FactorRow extends Document {
  userId: string;
  secret: string;
  confirmed: boolean;
  lastStep: number;
  recovery: string[];
  createdAt: number;
  failures: number;
  locks: number;
  lockedUntil: number;
  knownFailures?: number | null;
  knownLocks?: number | null;
  knownLockedUntil?: number | null;
  devices?: string[] | null;
  rev: number;
  enrollment: string | null;
}

/** The answer of a check: pass (with the recovery codes when the check confirmed a new factor), or why not. */
export type Check =
  | { kind: "pass"; recoveryCodes?: string[] }
  | { kind: "refuse"; reason: "required" | "setup-required" | "wrong" }
  | { kind: "refuse"; reason: "locked"; retryAfterSeconds: number };

/** A user's second factor: confirmed, set up or reset but not confirmed yet, or neither. */
export type FactorState = "none" | "pending" | "confirmed";

export interface Setup {
  secret: string;
  uri: string;
}

export type MfaError = KestrelError<"CONFLICT" | "NOT_FOUND" | "TRANSIENT" | "ENROLLMENT_CODE_REQUIRED"> | AuthzError;

/** The status `startSetup` answers when the account needs an enrollment code it did not give. */
export const ENROLLMENT_CODE_STATUS = 403;

/** Where a check comes from. */
export interface CheckOrigin {
  /** The request comes from a device the account signed in from before: its codes neither count towards nor wait for the lock that wrong codes from other devices set, and a pass leaves that lock in place. They count towards a lock of their own instead, `knownDeviceMaxFailures` wrong codes in a row for `knownDeviceLockSeconds`. Only a device whose `deviceId` already passed a check of this factor counts as known; a factor stored without that list treats every known device as known until its next reset. */
  knownDevice?: boolean | undefined;
  /** The stable id of the device that made the request known; a pass with `knownDevice` adds it to the factor's known devices. */
  deviceId?: string | undefined;
}

export interface MfaTotp {
  /** Checks the second factor of a caller whose password was just accepted; `code` is a time-based or a recovery code. */
  check(identity: Identity, code: string | undefined, origin?: CheckOrigin): Promise<Result<Check, MfaError>>;
  /** Stores a new, unconfirmed secret for the caller; the next check with a code for it confirms it. After a reset, or with `requireEnrollmentCode`, it needs the enrollment code the reset issued. */
  startSetup(identity: Identity, enrollmentCode?: string): Promise<Result<Setup, MfaError>>;
  /** Removes the user's factor and answers a one-time code the user needs to set up a new one. */
  reset(userId: string): Promise<Result<{ enrollmentCode: string }, MfaError>>;
  /** Removes every trace of the user, e.g. once the account is deleted. */
  forget(userId: string): Promise<Result<void, MfaError>>;
  /** The ids of the users with a confirmed factor. */
  usersWithFactor(): Promise<Result<ReadonlySet<string>, MfaError>>;
  /** The factor state of every user with a stored factor, by user id; a user missing from it has none. */
  factorStates(): Promise<Result<ReadonlyMap<string, FactorState>, MfaError>>;
}

const STEP_SECONDS = 30;
const DIGITS = 6;
const WINDOW = 1;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(data: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of data) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.replace(/[\s=-]/g, "").toUpperCase()) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error("mfa/totp: stored secret is not base32 (A-Z, 2-7)");
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The time-based one-time code (six digits from an HMAC over SHA1) of `secret` for the 30-second time step `step`. */
export function totp(secret: Uint8Array, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", secret).update(counter).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 15;
  const binary =
    (((mac[offset] ?? 0) & 127) << 24) |
    ((mac[offset + 1] ?? 0) << 16) |
    ((mac[offset + 2] ?? 0) << 8) |
    (mac[offset + 3] ?? 0);
  return String(binary % 10 ** DIGITS).padStart(DIGITS, "0");
}

function keyOf(secretKey: string): Buffer {
  const key = /^[0-9a-fA-F]{64}$/.test(secretKey)
    ? Buffer.from(secretKey, "hex")
    : /^[A-Za-z0-9_-]{43}=?$/.test(secretKey)
      ? Buffer.from(secretKey, "base64url")
      : undefined;
  if (key === undefined || key.length !== 32)
    throw new Error("mfa/totp: secretKey must be 32 bytes, as 64 hex digits or 43 base64url characters");
  return key;
}

function seal(key: Buffer, plain: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(
    ".",
  );
}

function unseal(key: Buffer, sealed: string): Buffer | undefined {
  const [version, iv, tag, data] = sealed.split(".");
  if (version !== "v1" || iv === undefined || tag === undefined || data === undefined) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]);
  } catch {
    return undefined;
  }
}

const RECOVERY_GROUPS = 5;
const MAX_LOCK_SECONDS = 86_400;
const MAX_KNOWN_LOCK_SECONDS = 30 * 86_400;
const MAX_RETRIES = 50;
const MAX_DEVICES = 20;

function recoveryCode(): string {
  const raw = Array.from({ length: RECOVERY_GROUPS * 5 }, () => BASE32[randomInt(32)]).join("");
  return (raw.match(/.{5}/g) ?? []).join("-");
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function labelOf(identity: Identity): string {
  const name = identity.claims.username ?? identity.claims.name;
  return typeof name === "string" && name !== "" ? name : identity.id;
}

export async function createMfaTotp(
  config: Config,
  db: Persistence,
  now: () => number = Date.now,
  authz?: Authz,
): Promise<MfaTotp> {
  const key = keyOf(config.secretKey);
  const keys = [key, ...(config.previousSecretKeys ?? []).map(keyOf)];
  const recoveryKeyOf = (k: Buffer): Buffer => createHmac("sha256", k).update("mfa-totp recovery codes").digest();
  const recoveryKey = recoveryKeyOf(key);
  const recoveryKeys = keys.map(recoveryKeyOf);
  const normalized = (code: string): string => code.replace(/[\s-]/g, "").toUpperCase();
  const enrollmentDigests = (code: string): string[] =>
    recoveryKeys.map((k) =>
      createHmac("sha256", k)
        .update(`enrollment:${normalized(code)}`)
        .digest("base64url"),
    );
  const recoveryDigests = (code: string): string[] =>
    recoveryKeys.map((k) => createHmac("sha256", k).update(normalized(code)).digest("base64url"));
  const recoveryDigest = (code: string): string =>
    createHmac("sha256", recoveryKey).update(normalized(code)).digest("base64url");
  const enrollmentDigest = (code: string): string =>
    createHmac("sha256", recoveryKey)
      .update(`enrollment:${normalized(code)}`)
      .digest("base64url");
  const ready = await db.ensureCollection(FACTORS, {
    userId: { type: "string", unique: true },
    secret: "string",
    confirmed: "boolean",
    lastStep: "number",
    recovery: "json",
    createdAt: "number",
    failures: "number",
    locks: "number",
    lockedUntil: "number",
    knownFailures: "number",
    knownLocks: "number",
    knownLockedUntil: "number",
    devices: "json",
    rev: "number",
    enrollment: "string",
  });
  if (isErr(ready)) throw new Error(`mfa/totp: setup failed: ${ready.error.message}`);
  const recoveriesReady = await db.ensureCollection(RECOVERIES, { appliedAt: "number", ...RECOVERY_EVENT_FIELDS });
  if (isErr(recoveriesReady)) throw new Error(`mfa/totp: setup failed: ${recoveriesReady.error.message}`);

  const factorOf = (userId: string): Promise<Result<FactorRow | null, PersistenceError>> =>
    db.findOne<FactorRow>(FACTORS, { userId });

  const required = async (identity: Identity): Promise<Result<boolean, AuthzError>> => {
    const rule = config.enforce;
    if (rule === "all") return ok(true);
    if (rule === "none") return ok(false);
    if (!authz) return ok(true);
    for (const permission of rule.permissions) {
      const allowed = await authz.can(identity, permission);
      if (isErr(allowed)) return allowed;
      if (allowed.value) return ok(true);
    }
    return ok(false);
  };

  const opened = (row: FactorRow): { secret: Buffer; current: boolean } | undefined => {
    for (const [index, k] of keys.entries()) {
      const secret = unseal(k, row.secret);
      if (secret !== undefined) return { secret, current: index === 0 };
    }
    return undefined;
  };

  const matchingStep = (secret: Buffer, lastStep: number, code: string): number | undefined => {
    if (!/^\d{6}$/.test(code)) return undefined;
    const current = Math.floor(now() / 1000 / STEP_SECONDS);
    for (let offset = -WINDOW; offset <= WINDOW; offset++) {
      const step = current + offset;
      if (step > lastStep && sameText(totp(secret, step), code)) return step;
    }
    return undefined;
  };

  const change = async (
    row: FactorRow,
    patch: Partial<Omit<FactorRow, "id">>,
  ): Promise<Result<FactorRow | undefined, PersistenceError>> => {
    const rev = row.rev ?? 0;
    const changed = await db.updateMany<FactorRow>(FACTORS, { id: row.id, rev }, { ...patch, rev: rev + 1 });
    if (isErr(changed)) return changed;
    return ok(changed.value === 1 ? { ...row, ...patch, rev: rev + 1 } : undefined);
  };

  const busy = (): Result<never, MfaError> =>
    err(failure("TRANSIENT", "mfa/totp: the factor kept changing while it was checked"));

  const update = async (
    first: FactorRow,
    plan: (row: FactorRow) => Partial<Omit<FactorRow, "id">> | undefined,
  ): Promise<Result<FactorRow | undefined, MfaError>> => {
    let row: FactorRow | null = first;
    for (let attempt = 0; attempt < MAX_RETRIES && row !== null; attempt++) {
      const patch = plan(row);
      if (patch === undefined) return ok(undefined);
      const changed = await change(row, patch);
      if (isErr(changed)) return changed;
      if (changed.value !== undefined) return ok(changed.value);
      const fresh = await factorOf(first.userId);
      if (isErr(fresh)) return fresh;
      row = fresh.value;
    }
    return row === null ? ok(undefined) : busy();
  };

  const put = async (
    userId: string,
    plan: (row: FactorRow | null) => Promise<Result<Partial<Omit<FactorRow, "id">>, MfaError>>,
  ): Promise<Result<void, MfaError>> => {
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const found = await factorOf(userId);
      if (isErr(found)) return found;
      const planned = await plan(found.value);
      if (isErr(planned)) return planned;
      if (found.value !== null) {
        const changed = await change(found.value, planned.value);
        if (isErr(changed)) return changed;
        if (changed.value !== undefined) return ok();
        continue;
      }
      const created = await db.createOne<FactorRow>(FACTORS, { ...blankFactor(userId, now()), ...planned.value });
      if (!isErr(created)) return ok();
      if (created.error.code !== "CONFLICT") return created;
    }
    return err(
      failure("TRANSIENT", "mfa/totp: the factor kept changing while it was written, so nothing was written", {
        hint: "send the request again",
      }),
    );
  };

  const knownMaxFailures = config.knownDeviceMaxFailures ?? config.maxFailures * 5;
  const knownLockMs = (config.knownDeviceLockSeconds ?? MAX_LOCK_SECONDS) * 1000;
  const lockEnd = (row: FactorRow, known: boolean): number => (known ? row.knownLockedUntil : row.lockedUntil) ?? 0;
  const lockedFor = (row: FactorRow, known: boolean): number => Math.ceil((lockEnd(row, known) - now()) / 1000);

  const countAttempt = (row: FactorRow): Promise<Result<FactorRow | undefined, MfaError>> =>
    update(row, (current) => {
      if (current.secret === "" || (current.lockedUntil ?? 0) > now()) return undefined;
      const failures = (current.failures ?? 0) + 1;
      const locking = failures >= config.maxFailures;
      const locks = (current.locks ?? 0) + (locking ? 1 : 0);
      const lockedUntil = locking
        ? now() + Math.min(config.lockSeconds * 2 ** (locks - 1), MAX_LOCK_SECONDS) * 1000
        : (current.lockedUntil ?? 0);
      return { failures: locking ? 0 : failures, locks, lockedUntil };
    });

  const countKnownAttempt = (row: FactorRow): Promise<Result<FactorRow | undefined, MfaError>> =>
    update(row, (current) => {
      if (current.secret === "" || (current.knownLockedUntil ?? 0) > now()) return undefined;
      const knownFailures = (current.knownFailures ?? 0) + 1;
      const locking = knownFailures >= knownMaxFailures;
      const knownLocks = (current.knownLocks ?? 0) + (locking ? 1 : 0);
      const lockMs = Math.min(
        knownLockMs * 2 ** (knownLocks - 1),
        Math.max(knownLockMs, MAX_KNOWN_LOCK_SECONDS * 1000),
      );
      return {
        knownFailures: locking ? 0 : knownFailures,
        knownLocks,
        knownLockedUntil: locking ? now() + lockMs : (current.knownLockedUntil ?? 0),
      };
    });

  const isKnown = (row: FactorRow, origin: CheckOrigin): boolean => {
    if (origin.knownDevice !== true) return false;
    const devices = row.devices ?? null;
    return devices === null || (origin.deviceId !== undefined && devices.includes(origin.deviceId));
  };

  const remembered = (row: FactorRow, origin: CheckOrigin): Partial<FactorRow> => {
    const devices = row.devices ?? null;
    if (origin.knownDevice !== true || origin.deviceId === undefined || devices === null) return {};
    const id = origin.deviceId;
    return { devices: [...devices.filter((device) => device !== id), id].slice(-MAX_DEVICES) };
  };

  const settle = async (
    row: FactorRow,
    plan: (row: FactorRow) => Partial<Omit<FactorRow, "id">> | undefined,
    answer: Check,
    origin: CheckOrigin,
    known: boolean,
  ): Promise<Result<Check, MfaError>> => {
    const settled = await update(row, (current) => {
      const patch = plan(current);
      if (patch === undefined) return undefined;
      const cleared = known
        ? { knownFailures: 0, knownLocks: 0, knownLockedUntil: 0 }
        : { failures: 0, locks: 0, lockedUntil: 0 };
      return { ...patch, ...cleared, ...remembered(current, origin) };
    });
    if (isErr(settled)) return settled;
    return ok(settled.value !== undefined ? answer : { kind: "refuse", reason: "wrong" });
  };

  const WRONG: Check = { kind: "refuse", reason: "wrong" };

  return {
    async check(identity, code, origin = {}) {
      const found = await factorOf(identity.id);
      if (isErr(found)) return found;
      const row = found.value !== null && found.value.secret !== "" ? found.value : null;
      const given = code?.replace(/[\s-]/g, "") ?? "";
      const known = row !== null && isKnown(row, origin);

      if (row !== null && given !== "") {
        const counted = known ? await countKnownAttempt(row) : await countAttempt(row);
        if (isErr(counted)) return counted;
        const attempt = counted.value;
        if (attempt === undefined) {
          const fresh = await factorOf(identity.id);
          if (isErr(fresh)) return fresh;
          const lockedRow = fresh.value;
          return ok(
            lockedRow !== null && lockEnd(lockedRow, known) > now()
              ? { kind: "refuse", reason: "locked", retryAfterSeconds: lockedFor(lockedRow, known) }
              : WRONG,
          );
        }
        const secret = opened(attempt);
        const step = secret === undefined ? undefined : matchingStep(secret.secret, attempt.lastStep, given);
        const resealed = secret !== undefined && !secret.current ? { secret: seal(key, secret.secret) } : {};
        const sameSecret = (current: FactorRow): boolean => current.secret === attempt.secret;

        if (attempt.confirmed) {
          if (step !== undefined)
            return settle(
              attempt,
              (current) =>
                sameSecret(current) && step > current.lastStep ? { lastStep: step, ...resealed } : undefined,
              { kind: "pass" },
              origin,
              known,
            );
          const digests = new Set(recoveryDigests(given));
          if (!attempt.recovery.some((stored) => digests.has(stored))) return ok(WRONG);
          return settle(
            attempt,
            (current) => {
              const kept = current.recovery.filter((stored) => !digests.has(stored));
              return kept.length < current.recovery.length ? { recovery: kept } : undefined;
            },
            { kind: "pass" },
            origin,
            known,
          );
        }

        if (step === undefined) return ok(WRONG);
        const recoveryCodes = Array.from({ length: config.recoveryCodes }, recoveryCode);
        return settle(
          attempt,
          (current) =>
            !current.confirmed && sameSecret(current) && step > current.lastStep
              ? {
                  confirmed: true,
                  lastStep: step,
                  recovery: recoveryCodes.map(recoveryDigest),
                  enrollment: null,
                  ...resealed,
                }
              : undefined,
          { kind: "pass", recoveryCodes },
          origin,
          known,
        );
      }

      if (row !== null && row.confirmed) return ok({ kind: "refuse", reason: "required" });
      const needed = await required(identity);
      if (isErr(needed)) return needed;
      return ok(needed.value ? { kind: "refuse", reason: "setup-required" } : { kind: "pass" });
    },

    async startSetup(identity, enrollmentCode) {
      const secret = randomBytes(20);
      const stored = await put(identity.id, async (row) => {
        if (row?.confirmed === true)
          return err(
            failure("CONFLICT", "mfa/totp: this account already has a second factor; an administrator can reset it"),
          );
        const expected = row?.enrollment ?? null;
        let codeNeeded = expected !== null;
        if (!codeNeeded && row === null && config.requireEnrollmentCode) {
          const anyFactor = await db.findOne<FactorRow>(FACTORS, { confirmed: true });
          if (isErr(anyFactor)) return anyFactor;
          codeNeeded = anyFactor.value !== null;
        }
        if (codeNeeded) {
          const blank = enrollmentCode === undefined || enrollmentCode.trim() === "";
          const given = blank ? [] : enrollmentDigests(enrollmentCode);
          if (expected === null || !given.some((digest) => sameText(digest, expected))) {
            return err(
              customFailure(
                "ENROLLMENT_CODE_REQUIRED",
                ENROLLMENT_CODE_STATUS,
                "mfa/totp: setting up this account's second factor needs the enrollment code an administrator issued",
                { details: { enrollmentCodeGiven: !blank } },
              ),
            );
          }
        }
        return ok({ secret: seal(key, secret), lastStep: 0, recovery: [], devices: [] });
      });
      if (isErr(stored)) return stored;
      const encoded = base32Encode(secret);
      const issuer = encodeURIComponent(config.issuer);
      return ok({
        secret: encoded,
        uri: `otpauth://totp/${issuer}:${encodeURIComponent(labelOf(identity))}?secret=${encoded}&issuer=${issuer}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`,
      });
    },

    async reset(userId) {
      const enrollmentCode = recoveryCode();
      const stored = await put(userId, async () =>
        ok({ ...blankFactor(userId, now()), enrollment: enrollmentDigest(enrollmentCode) }),
      );
      return isErr(stored) ? stored : ok({ enrollmentCode });
    },

    async forget(userId) {
      const removed = await db.deleteMany(FACTORS, { userId });
      if (isErr(removed)) return removed;
      return ok();
    },

    async usersWithFactor() {
      const rows = await db.findMany<FactorRow>(FACTORS, { confirmed: true });
      if (isErr(rows)) return rows;
      return ok(new Set(rows.value.items.map((row) => row.userId)));
    },

    async factorStates() {
      const rows = await db.findMany<FactorRow>(FACTORS, {});
      if (isErr(rows)) return rows;
      const stateOf = (row: FactorRow): FactorState =>
        row.confirmed ? "confirmed" : row.secret !== "" || row.enrollment !== null ? "pending" : "none";
      return ok(new Map(rows.value.items.map((row) => [row.userId, stateOf(row)])));
    },
  };
}

/** The account whose second factor a recovery removes, and the value that tells one recovery from the next: the password hash given to the authn module's own recovery. */
export interface Recovery {
  username: string;
  passwordHash: string;
}

/** The id of the account stored under exactly `username`, or `null` when there is none. */
export type FindAccount = (username: string) => Promise<Result<string | null, KestrelError<"TRANSIENT">>>;

interface RecoveryRow extends Document {
  appliedAt: number;
}

function blankFactor(userId: string, createdAt: number): Omit<FactorRow, "id"> {
  return {
    userId,
    secret: "",
    confirmed: false,
    lastStep: 0,
    recovery: [],
    createdAt,
    failures: 0,
    locks: 0,
    lockedUntil: 0,
    knownFailures: 0,
    knownLocks: 0,
    knownLockedUntil: 0,
    devices: [],
    rev: 0,
    enrollment: null,
  };
}

/**
 * Removes the second factor of the account `recovery.username` names (trimmed, in NFC, matched as stored, or else without control characters), with its
 * lock and known devices, and leaves an empty factor row, so the account sets up a new factor at its next sign-in
 * without an enrollment code. Applies once per value: a start with a value already applied changes nothing, so a
 * factor set up since stays. The hash is checked like the authn module checks it: one that is not a scrypt hash
 * throws, one that checks no password changes nothing. Needs the collections
 * `createMfaTotp` ensures; throws when the database or `findAccount` fails.
 */
export async function recoverFactor(
  db: Persistence,
  recovery: Recovery,
  findAccount: FindAccount,
  logger: Logger,
  now: () => number = Date.now,
): Promise<void> {
  const username = canonicalName(recovery.username);
  const checked = checkPasswordHash(recovery.passwordHash);
  if (!checked.ok && checked.kind === "malformed") throw malformedHashError("mfa/totp", `recovery: ${checked.reason}`);
  if (!checked.ok) {
    logWarn(
      logger,
      `mfa/totp: recovery.passwordHash checks no password (${checked.reason}); nothing was changed; set it again with hashPassword()`,
    );
    return;
  }
  const id = createHash("sha256")
    .update(`mfa/totp recovery\0${username}\0${recovery.passwordHash}`)
    .digest("base64url");
  const applied = await db.findOne<RecoveryRow>(RECOVERIES, { id });
  if (isErr(applied)) throw new Error(`mfa/totp: setup failed: ${applied.error.message}`);
  if (applied.value) {
    logger.info(
      `mfa/totp: recovery for account "${username}" was applied at ${new Date(applied.value.appliedAt).toISOString()}; it applies again only with another passwordHash`,
    );
    return;
  }
  let userId: string | null = null;
  for (const name of storedNames(recovery.username)) {
    const found = await findAccount(name);
    if (isErr(found)) throw new Error(`mfa/totp: setup failed: ${found.error.message}`);
    userId = found.value;
    if (userId !== null) break;
  }
  if (userId === null) {
    logWarn(
      logger,
      `mfa/totp: recovery names no account "${username}" (names match as stored, letter case included); nothing was changed`,
    );
    return;
  }
  const removed = await db.deleteMany(FACTORS, { userId });
  if (isErr(removed)) throw new Error(`mfa/totp: setup failed: ${removed.error.message}`);
  const blank = await db.createOne<FactorRow>(FACTORS, blankFactor(userId, now()));
  if (isErr(blank)) throw new Error(`mfa/totp: setup failed: ${blank.error.message}`);
  const marked = await db.createOne<RecoveryRow>(RECOVERIES, { id, appliedAt: now(), ...pendingRecoveryEvent(userId) });
  if (isErr(marked) && marked.error.code !== "CONFLICT")
    throw new Error(`mfa/totp: setup failed: ${marked.error.message}`);
  const what = removed.value > 0 ? "removed the second factor of" : "found no second factor for";
  logWarn(logger, `mfa/totp: recovery ${what} account "${username}"; it sets up a new one at its next sign-in`, {
    userId,
  });
}
