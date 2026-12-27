import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type {
  Document,
  Filter,
  Page,
  Persistence,
  PersistenceError,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { RunEndEvent } from "@michaelthielemann/kestrel";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";

export const COLLECTION = "audit_entries";

const CHUNK = 200;
const DAY_MS = 86400000;

export interface AuditEntry {
  eventId: string | null;
  event: string;
  at: number;
  identityId: string | null;
  /** The client address of the request behind the entry, when it had one. */
  ip?: string | null;
  params: Record<string, string>;
}

interface EntryRow extends Document {
  eventId: string | null;
  event: string;
  at: number;
  identityId: string | null;
  ip: string | null;
  params: Record<string, string>;
}

/** An entry as `list` returns it: the stored row with its id. */
export interface StoredAuditEntry {
  id: string;
  eventId: string | null;
  event: string;
  at: number;
  identityId: string | null;
  ip: string | null;
  params: Record<string, string>;
}

/** What `list` filters by: the exact event name, the acting identity and a span of `at`, both bounds included. */
export interface AuditQuery {
  event?: string;
  identityId?: string;
  from?: number;
  to?: number;
  limit: number;
  offset: number;
}

export interface Audit {
  record(entry: AuditEntry): Promise<Result<void, PersistenceError>>;
  /** Writes the entry like `record` and reports whether a row was written: `created` is `false` when an entry with the same `eventId` is already stored. */
  recordOnce(entry: AuditEntry): Promise<Result<{ created: boolean }, PersistenceError>>;
  /**
   * Clears the identity id and every param that holds that user's id or carries it as a JSON string (a key or a value of a JSON param), and removes the id from the JSON
   * array in `params.ids` (the param goes when nothing else is left in it), so only the event, its time and
   * the other params remain; an entry never takes on a different user. With `username`, the login name
   * the user had, a `username` param that holds that name as a sign-in entry keeps it goes as well.
   * Returns how many entries changed; a second call for the same user changes nothing and returns 0.
   */
  anonymize(
    identityId: string,
    username?: string,
  ): Promise<Result<number, PersistenceError | KestrelError<"VALIDATION">>>;
  /** How many entries are older than `days` days, the ones `prune(days)` would remove. */
  countOlderThan(days: number): Promise<Result<number, PersistenceError>>;
  /** Removes every entry older than `retentionDays` days and returns how many were removed. */
  prune(retentionDays: number): Promise<Result<number, PersistenceError>>;
  /** One page of the entries `query` matches, newest first, with the number of all matches. */
  list(query: AuditQuery): Promise<Result<Page<StoredAuditEntry>, PersistenceError>>;
}

function baseFilter(query: AuditQuery): Filter {
  return {
    ...(query.event === undefined ? {} : { event: query.event }),
    ...(query.identityId === undefined ? {} : { identityId: query.identityId }),
  };
}

function upperBound(query: AuditQuery): Filter {
  if (query.to !== undefined) return { at: { lte: query.to } };
  if (query.from !== undefined) return { at: { gte: query.from } };
  return {};
}

function idListOf(value: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function withoutUser(
  params: Record<string, string>,
  identityId: string,
  username: string | undefined,
): Record<string, string> {
  let changed = false;
  const kept: [string, string][] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === identityId || (key === "username" && value === username)) {
      changed = true;
      continue;
    }
    const ids = key === "ids" ? idListOf(value) : undefined;
    if (ids === undefined && value.includes(JSON.stringify(identityId))) {
      changed = true;
      continue;
    }
    if (ids === undefined || !ids.includes(identityId)) {
      kept.push([key, value]);
      continue;
    }
    changed = true;
    const others = ids.filter((id) => id !== identityId);
    if (others.length > 0) kept.push([key, JSON.stringify(others)]);
  }
  return changed ? Object.fromEntries(kept) : params;
}

export async function createAuditPersistence(db: Persistence, now: () => number = Date.now): Promise<Audit> {
  const prepared = await db.ensureCollection(
    COLLECTION,
    { eventId: "string", event: "string", at: "number", identityId: "string", ip: "string", params: "json" },
    { indexes: [["at"]] },
  );
  if (isErr(prepared)) throw new Error(`audit/persistence: ${prepared.error.message}`);
  const anonymising = new Set<ReturnType<typeof db.createOne<EntryRow>>[]>();
  async function recordOnce(entry: AuditEntry): Promise<Result<{ created: boolean }, PersistenceError>> {
    if (entry.eventId !== null) {
      const existing = await db.findOne(COLLECTION, { eventId: entry.eventId });
      if (isErr(existing)) return existing;
      if (existing.value !== null) return ok({ created: false });
    }
    const creating = db.createOne<EntryRow>(COLLECTION, { ...entry, ip: entry.ip ?? null });
    for (const recorded of anonymising) recorded.push(creating);
    const created = await creating;
    if (isErr(created)) return created;
    return ok({ created: true });
  }

  return {
    async record(entry) {
      const recorded = await recordOnce(entry);
      if (isErr(recorded)) return recorded;
      return ok();
    },

    recordOnce,

    async anonymize(identityId, username) {
      const name = username === undefined || username === "" ? undefined : loggable(username);
      const began = now();
      let changed = 0;
      const clear = async (rows: EntryRow[]): Promise<Result<void, PersistenceError>> => {
        for (const row of rows) {
          const params = withoutUser(row.params, identityId, name);
          const clearIdentity = row.identityId === identityId;
          if (!clearIdentity && params === row.params) continue;
          const updated = await db.updateMany<EntryRow>(
            COLLECTION,
            { id: row.id },
            { ...(clearIdentity ? { identityId: null } : {}), ...(params === row.params ? {} : { params }) },
          );
          if (isErr(updated)) return updated;
          changed += updated.value;
        }
        return ok();
      };
      const recorded: ReturnType<typeof db.createOne<EntryRow>>[] = [];
      anonymising.add(recorded);
      try {
        for (const filter of [{}, { at: { gte: began } }]) {
          const walked = await eachPage<EntryRow>(db, COLLECTION, { filter, pageSize: CHUNK }, clear);
          if (isErr(walked)) return walked;
        }
        for (let creating = recorded.shift(); creating !== undefined; creating = recorded.shift()) {
          const created = await creating;
          const cleared = isErr(created) ? ok() : await clear([created.value]);
          if (isErr(cleared)) return cleared;
        }
        return ok(changed);
      } finally {
        anonymising.delete(recorded);
      }
    },

    async list(query) {
      const page = await db.findMany<EntryRow>(
        COLLECTION,
        { ...baseFilter(query), ...upperBound(query) },
        { sort: { at: "desc" }, limit: query.limit, offset: query.offset, withTotal: true },
      );
      if (isErr(page)) return page;
      const { from } = query;
      let earlier = 0;
      if (from !== undefined && query.to !== undefined) {
        const counted = await db.count(COLLECTION, { ...baseFilter(query), at: { lt: from } });
        if (isErr(counted)) return counted;
        earlier = counted.value;
      }
      const rows = from === undefined ? page.value.items : page.value.items.filter((row) => row.at >= from);
      const items = rows.map((row) => ({
        id: row.id,
        eventId: row.eventId,
        event: row.event,
        at: row.at,
        identityId: row.identityId,
        ip: row.ip,
        params: row.params,
      }));
      return ok({ items, total: Math.max(0, page.value.total - earlier) });
    },

    async countOlderThan(days) {
      return db.count(COLLECTION, { at: { lt: now() - days * DAY_MS } });
    },

    async prune(retentionDays) {
      const removed = await db.deleteMany(COLLECTION, { at: { lt: now() - retentionDays * DAY_MS } });
      if (isErr(removed)) return removed;
      return ok(removed.value);
    },
  };
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function rolesOf(result: unknown): string[] | undefined {
  return typeof result === "object" && result !== null && "roles" in result ? strings(result.roles) : undefined;
}

/**
 * Builds the entry for an event envelope: the route params, the event's `id` as `params.id` and its `ids` as
 * `params.ids` (a JSON array) where the route had no such param, and of a `result` only its `roles`, sorted, as
 * `params.roles` (a JSON array); nothing else of the result.
 */
export function entryFromEventData(data: Record<string, unknown>): AuditEntry {
  const { eventId, event, at, identity, params, id, ids, ip, result } = data;
  if (typeof event !== "string" || typeof at !== "number")
    throw new Error("audit/persistence: payload is not event data (expected event and at)");
  const identityId =
    typeof identity === "object" && identity !== null && "id" in identity && typeof identity.id === "string"
      ? identity.id
      : null;
  const own = typeof params === "object" && params !== null ? boundaryCast<Record<string, string>>(params, "json") : {};
  const merged: Record<string, string> = { ...own };
  if (typeof id === "string" && own.id === undefined) merged.id = id;
  const idList = strings(ids);
  if (idList !== undefined && own.ids === undefined) merged.ids = JSON.stringify(idList);
  const roles = rolesOf(result);
  if (roles !== undefined && own.roles === undefined) merged.roles = JSON.stringify([...roles].sort());
  return {
    eventId: typeof eventId === "string" ? eventId : null,
    event,
    at,
    identityId,
    ip: typeof ip === "string" ? ip : null,
    params: merged,
  };
}

const EVENT_IDENTITY = new Set(["eventId", "event", "at"]);
const PARAM_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COUNT_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;
const COUNTS_DEPTH = 2;

/** The most characters of a param `audit.recordModuleEvent` stores from a plain object of counts, as JSON. */
export const COUNTS_PARAM_LENGTH = 4096;

function isCounts(value: unknown, depth: number): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (depth === 0 || typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.entries(value).every(([key, item]) => COUNT_KEY.test(key) && isCounts(item, depth - 1));
}

function moduleEventParam(value: unknown): string | undefined {
  if (typeof value === "string") return loggable(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : undefined;
  if (!isCounts(value, COUNTS_DEPTH)) return undefined;
  const json = JSON.stringify(value);
  return json.length <= COUNTS_PARAM_LENGTH ? json : undefined;
}

/**
 * Builds the entry for an event a module emitted with its own data and no event envelope: `event` is the name the
 * run was started by, `at` the time it is recorded and the string in `data[userMember]` the acting identity. The
 * `eventId`, `event` and `at` every delivery module adds to the data are not params. Of the other members only
 * those named like an identifier are kept as params: a string cut to 256 characters with control characters
 * replaced, a finite number or a boolean as text, and a plain object of counts (numbers, or objects of numbers,
 * under short keys) as JSON of at most {@link COUNTS_PARAM_LENGTH} characters; every other member is left out.
 * Answers why it cannot when the data carries the envelope of an `events.emit` step (its `identity`) or no
 * user id in `userMember`.
 */
export function entryFromModuleEvent(
  event: string,
  data: Record<string, unknown>,
  userMember: string,
  at: number,
): AuditEntry | string {
  if ("identity" in data)
    return "the event data carries the event envelope of an events.emit step (identity); record it with audit.record";
  const identityId = data[userMember];
  if (typeof identityId !== "string" || identityId === "") return `the event data carries no user id in ${userMember}`;
  const params: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === userMember || EVENT_IDENTITY.has(key) || !PARAM_KEY.test(key)) continue;
    const param = moduleEventParam(value);
    if (param !== undefined) params[key] = param;
  }
  return { eventId: null, event, at, identityId: loggable(identityId), ip: null, params };
}

const LOGGED_TEXT_LENGTH = 256;

function loggable(text: string): string {
  let out = "";
  for (const char of text) {
    if (out.length >= LOGGED_TEXT_LENGTH) break;
    const code = char.codePointAt(0) ?? 0;
    out += code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 ? " " : char;
  }
  return out.slice(0, LOGGED_TEXT_LENGTH);
}

/** The steps whose failure `auth.failed` records by default: every check of a password or a second factor. */
export const DEFAULT_FAILED_STEPS: readonly string[] = [
  "authn.login",
  "authn.confirmPassword",
  "authn.changePassword",
  "mfa.check",
  "mfa.startSetup",
];

const THROTTLE_MS = 60_000;

const SECOND_FACTOR_PROMPTS = new Set(["SECOND_FACTOR_REQUIRED", "SECOND_FACTOR_SETUP_REQUIRED"]);

function asksForSecondFactor(event: RunEndEvent): boolean {
  if (event.code === undefined) return false;
  if (SECOND_FACTOR_PROMPTS.has(event.code)) return true;
  return event.code === "ENROLLMENT_CODE_REQUIRED" && event.details?.enrollmentCodeGiven === false;
}

/**
 * Turns the end of an HTTP run into a security entry, or `null` when it is none: `auth.failed` when one of
 * `failedSteps` failed (with the attempted `username` when the step reported one and `recordAttemptedUsername`
 * is not `false`), `auth.secondFactorRequested` instead when that failure only asks for a second factor, its
 * setup or a missing enrollment code,
 * `access.denied` for a 403 and `access.rateLimited` for a 429. The entry carries the client address, the
 * identity known at the end of the run and the pipeline, step and code; never a body.
 */
export function securityEntry(
  event: RunEndEvent,
  failedSteps: readonly string[],
  options: { recordAttemptedUsername?: boolean } = {},
): AuditEntry | null {
  if (event.trigger.kind !== "http" || event.status < 400) return null;
  const step = event.step ?? "";
  const signIn = event.step !== undefined && failedSteps.includes(event.step);
  const name = signIn
    ? asksForSecondFactor(event)
      ? "auth.secondFactorRequested"
      : "auth.failed"
    : event.status === 403
      ? "access.denied"
      : event.status === 429
        ? "access.rateLimited"
        : null;
  if (name === null) return null;
  const params: Record<string, string> = { pipeline: event.pipeline, step, code: event.code ?? "" };
  const username = event.details?.username;
  if (signIn && options.recordAttemptedUsername !== false && typeof username === "string")
    params.username = loggable(username);
  return {
    eventId: null,
    event: name,
    at: event.at,
    identityId: event.identityId ?? null,
    ip: event.ip ?? null,
    params,
  };
}

/**
 * Keeps a flood of denied or rate-limited answers to one entry a minute per address, identity, pipeline and
 * step; the entry that ends a quiet minute carries in `params.suppressed` how many it left out.
 */
export function securityThrottle(): (entry: AuditEntry) => boolean {
  const seen = new Map<string, { at: number; suppressed: number }>();
  return (entry) => {
    if (entry.event !== "access.rateLimited" && entry.event !== "access.denied") return true;
    const key = [
      entry.event,
      entry.ip ?? "",
      entry.identityId ?? "",
      entry.params.pipeline ?? "",
      entry.params.step ?? "",
    ].join(" ");
    const previous = seen.get(key);
    if (previous !== undefined && entry.at - previous.at < THROTTLE_MS) {
      previous.suppressed += 1;
      return false;
    }
    if (previous !== undefined && previous.suppressed > 0) entry.params.suppressed = String(previous.suppressed);
    seen.set(key, { at: entry.at, suppressed: 0 });
    if (seen.size > 10_000) seen.clear();
    return true;
  };
}
