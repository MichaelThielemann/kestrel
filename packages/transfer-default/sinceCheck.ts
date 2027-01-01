import type { RunEndEvent } from "@michaelthielemann/kestrel";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { ACCOUNT_CHANGED } from "@michaelthielemann/kestrel-contracts/accounts";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import { deepEqual, isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { DeclaredEntry } from "./declaredData.ts";
import type { RouteKind } from "./derive.ts";
import { comparedWith } from "./rejudge.ts";
import { CHANGED_BY_ANOTHER_ENTRY, ENTRIES, JOBS, NOTHING_STORED, type EntryRow, type JobRow } from "./store.ts";

const CORRECTED = "corrected";
const CHANGED_SINCE = "changed-since-check";
const NOT_NOTED = "version-not-noted";
const SAME_ACCOUNT = "same-account";

/**
 * The reasons of an entry that leaves its stored document or account alone right before the write: it is another version than
 * the check compared with, no version was noted, as in a job that an older release checked, or another entry of the file has
 * changed the same account.
 */
export const LEFT_ALONE: readonly string[] = [CHANGED_SINCE, NOT_NOTED, SAME_ACCOUNT];

function leftAlone(
  row: Pick<EntryRow, "pass">,
  reason: typeof CHANGED_SINCE | typeof NOT_NOTED | typeof SAME_ACCOUNT,
): Partial<EntryRow> {
  return {
    state: "settled",
    reason,
    failure: null,
    ...(row.pass === "relink" ? {} : { outcome: "skipped" as const }),
  };
}

function renamed(value: unknown, ids: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return [...ids].reduce((text, [from, to]) => text.replaceAll(from, to), value);
  if (Array.isArray(value)) return value.map((item) => renamed(item, ids));
  return isRecord(value)
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renamed(item, ids)]))
    : value;
}

function writtenBefore(
  row: EntryRow,
  data: Record<string, unknown>,
  ids: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const kept = new Map(
    (row.notes ?? []).flatMap(({ reason, field, locale, written }) =>
      reason !== CORRECTED && field !== undefined && written !== undefined && (locale ?? row.locale) === row.locale
        ? [[field, written] as const]
        : [],
    ),
  );
  const written = Object.entries(data).flatMap(([field, value]) => {
    if (row.defer?.includes(field) === true) return [];
    const refs = (row.check?.refs ?? []).filter((ref) => ref.field === field);
    return [
      [
        field,
        kept.get(field) ??
          renamed(value, new Map(refs.map((ref) => [ref.id, ids[`${ref.target}:${ref.id}`] ?? ref.id]))),
      ] as const,
    ];
  });
  return Object.fromEntries(written);
}

/** What a run gets before it writes a stored document or account: `query` or `account`, which hold the write to the version or state that was judged, and `held`, that version when it is another one than before; or `ends`, how the entry ends without a write. */
export interface Since {
  query?: { expectedUpdatedAt: number };
  held?: Pick<EntryRow, "storedAt">;
  account?: string;
  ends?: Partial<EntryRow>;
}

interface Stores {
  db: Persistence;
  content?: Content;
  contentLocales?: ContentLocales;
}

function accountSince(row: EntryRow, kind: RouteKind, noted: string | null): Since {
  if (kind === "user") return {};
  if (noted === null) return { ends: leftAlone(row, NOT_NOTED) };
  return noted === CHANGED_BY_ANOTHER_ENTRY ? { ends: leftAlone(row, SAME_ACCOUNT) } : { account: noted };
}

async function documentSince(
  { db, content, contentLocales }: Stores,
  row: EntryRow,
  kind: RouteKind,
  { document, inFile }: Pick<DeclaredEntry, "document" | "inFile">,
  data: Record<string, unknown>,
  ids: Readonly<Record<string, string>>,
): Promise<Result<Since, KestrelError>> {
  if (content === undefined || row.collection === null || kind === "create" || document === undefined) return ok({});
  const single = kind === "set";
  const fresh = await db.findOne<EntryRow>(ENTRIES, { id: row.id });
  if (isErr(fresh)) return fresh;
  const storedAt = fresh.value?.storedAt ?? null;
  const isNoted = deepEqual(inFile ?? null, row.check?.undeclaredInFile ?? null);
  const ends = leftAlone(row, storedAt !== null ? CHANGED_SINCE : NOT_NOTED);
  if (document === null)
    return ok(!single ? {} : isNoted ? { query: { expectedUpdatedAt: NOTHING_STORED } } : { ends });
  if (storedAt !== null && document.updatedAt <= storedAt) return ok({ query: { expectedUpdatedAt: storedAt } });
  const accepted: Since = { query: { expectedUpdatedAt: document.updatedAt }, held: { storedAt: document.updatedAt } };
  const relinks = row.pass === "relink";
  if (relinks && storedAt !== null) return ok({ ends });
  const compared = await comparedWith(
    { content, contentLocales },
    row.collection,
    row.locale,
    relinks ? writtenBefore(row, data, ids) : data,
    document,
  );
  if (isErr(compared)) return compared;
  const status = compared.value;
  if (relinks) return ok(status === "unchanged" ? accepted : { ends });
  if (status === "unchanged")
    return ok({ ends: { state: "settled", outcome: "unchanged", reason: null, failure: null } });
  return ok(status === "changed" || single || !isNoted ? { ends } : accepted);
}

/**
 * Looks, right before the entry `row` is written, whether anybody but the job itself changed what it writes over since
 * the check.
 *
 * A content entry is written to the stored document that `entry` was compared with. It is written when nobody changed that
 * document. Otherwise, or when no version was noted, the entry is judged again by its fields in `data`: a language that is
 * still empty is written, unless the import would now leave out parts that the check did not note, one that holds the same
 * values by now is `unchanged`, and every other one keeps what is stored, for one of the reasons in {@link LEFT_ALONE}. A
 * single, whose save replaces all fields, is not written then. An entry that only waits for its references is written when
 * no version was noted and the document otherwise holds what the import wrote, with the new `ids` of its references.
 *
 * The entry of a user who is stored, and the one of their active flag, are held to the state noted with `user`, the entry
 * of the user: the write itself compares it and is not made in any other one. Without a noted state, and once
 * another entry of the file has changed the account, they are left alone.
 *
 * A check run and an entry that creates what it writes get nothing. Neither does a medium, its texts and its framing: an
 * import writes over no stored medium, and a text or a framing only where none is stored.
 */
export async function sinceCheck(
  stores: Stores,
  row: EntryRow,
  kind: RouteKind,
  entry: Pick<DeclaredEntry, "document" | "inFile">,
  data: Record<string, unknown>,
  ids: Readonly<Record<string, string>>,
  user: Pick<EntryRow, "accountState"> | null = null,
): Promise<Result<Since, KestrelError>> {
  if (row.pass === "check") return ok({});
  switch (row.area) {
    case "content":
      return documentSince(stores, row, kind, entry, data, ids);
    case "users":
    case "flag":
      return ok(accountSince(row, kind, user?.accountState ?? null));
    case "media":
    case "details":
    case "framing":
    case "ids":
      return ok({});
  }
}

/**
 * How the entry of a run ends whose write found another version of the document, or another state of the account, than it
 * was held to; `null` for any other end. The entry of an account leaves it alone. A content entry runs again and is judged
 * by {@link sinceCheck} against what is stored by then. A version the job wrote itself, from another entry of the document,
 * does not count as an attempt: that is every version up to the one the entry is held to by now, since only writes of the
 * job move that one on.
 */
export async function staleEnd(
  db: Persistence,
  row: EntryRow,
  event: Pick<RunEndEvent, "status" | "details">,
  maxAttempts: number,
): Promise<Result<Partial<EntryRow> | null, KestrelError>> {
  if (row.pass === "check") return ok(null);
  if (row.area === "users" || row.area === "flag") {
    if (event.status !== 409 || event.details?.reason !== ACCOUNT_CHANGED) return ok(null);
    const { jobId, sourceId } = row;
    const user = await db.findOne<EntryRow>(ENTRIES, { jobId, area: "users", collection: null, sourceId });
    if (isErr(user)) return user;
    return ok(leftAlone(row, user.value?.accountState === CHANGED_BY_ANOTHER_ENTRY ? SAME_ACCOUNT : CHANGED_SINCE));
  }
  if (row.area !== "content" || event.status !== 409 || event.details?.reason !== "stale") return ok(null);
  const { updatedAt } = event.details;
  const own = typeof updatedAt === "number" && updatedAt <= (row.storedAt ?? NOTHING_STORED);
  if (!own && row.attempts >= maxAttempts) return ok(leftAlone(row, CHANGED_SINCE));
  const job = await db.findOne<JobRow>(JOBS, { id: row.jobId });
  if (isErr(job)) return job;
  if (job.value?.phase === "cancelled")
    return ok({
      state: "settled",
      ...(row.pass === "relink" ? { reason: "relink-not-run" } : { outcome: "cancelled" as const }),
    });
  return ok({
    state: "pending",
    generation: row.generation + 1,
    runId: null,
    attempts: own ? row.attempts - 1 : row.attempts,
  });
}
