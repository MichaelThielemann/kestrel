import type { RunEndEvent } from "@michaelthielemann/kestrel";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { RouteKind } from "./derive.ts";
import { comparedWith } from "./rejudge.ts";
import { ENTRIES, JOBS, type EntryRow, type JobRow } from "./store.ts";

/** The reason of an entry whose stored document is another version than the check compared with. */
export const CHANGED_SINCE = "changed-since-check";

const NEVER_STORED = 0;

function leftAlone(row: Pick<EntryRow, "pass">): Partial<EntryRow> {
  return { state: "settled", reason: CHANGED_SINCE, failure: null, ...(row.pass === "relink" ? {} : { outcome: "skipped" as const }) };
}

/** What a run gets before it writes a stored document: `query`, which holds the write to the version that was judged, and `held`, that version when it is another one than before; or `ends`, how the entry ends without a write. */
export interface Since {
  query?: { expectedUpdatedAt: number };
  held?: Pick<EntryRow, "storedAt">;
  ends?: Partial<EntryRow>;
}

/**
 * Looks, right before the entry `row` is written to the stored document `target`, whether anybody but the job itself
 * changed that document since the check. When nobody did, the run may write. Otherwise the entry is judged again: a
 * language that is still empty is written, one that holds the same values by now is `unchanged`, and every other one
 * keeps what is stored (`changed-since-check`). A single, whose save replaces all fields, and an entry that only waits
 * for its references are not written after a change at all. A check run, an entry that creates its document and one
 * outside the content get nothing.
 */
export async function sinceCheck({ db, content }: { db: Persistence; content?: Content }, row: EntryRow, kind: RouteKind, target: string | null, data: Record<string, unknown>): Promise<Result<Since, KestrelError>> {
  if (content === undefined || row.pass === "check" || row.area !== "content" || row.collection === null || kind === "create") return ok({});
  const single = kind === "set";
  const found = await content.get(row.collection, single ? undefined : (target ?? undefined), row.locale === null ? {} : { locale: row.locale });
  if (isErr(found)) return causedOutsideEntry(found.error) ? found : ok({});
  const fresh = await db.findOne<EntryRow>(ENTRIES, { id: row.id });
  if (isErr(fresh)) return fresh;
  const storedAt = fresh.value?.storedAt ?? null;
  const document = found.value;
  if (document === null) return ok(single ? { query: { expectedUpdatedAt: NEVER_STORED } } : {});
  if (storedAt !== null && document.updatedAt <= storedAt) return ok({ query: { expectedUpdatedAt: storedAt } });
  if (row.pass === "relink") return ok({ ends: leftAlone(row) });
  const status = comparedWith(content, row.collection, row.locale, data, document);
  if (status === "unchanged") return ok({ ends: { state: "settled", outcome: "unchanged", reason: null, failure: null } });
  if (status === "changed" || single) return ok({ ends: leftAlone(row) });
  return ok({ query: { expectedUpdatedAt: document.updatedAt }, held: { storedAt: document.updatedAt } });
}

/**
 * How the content entry of a run ends whose write found another version of the document than it was held to; `null` for
 * any other end. The entry runs again and is judged by {@link sinceCheck} against what is stored by then. A version the
 * job wrote itself, from another entry of the document, does not count as an attempt: that is every version up to the one
 * the entry is held to by now, since only writes of the job move that one on.
 */
export async function staleEnd(db: Persistence, row: EntryRow, event: Pick<RunEndEvent, "status" | "details">, maxAttempts: number): Promise<Result<Partial<EntryRow> | null, KestrelError>> {
  if (row.area !== "content" || row.pass === "check" || event.status !== 409 || event.details?.reason !== "stale") return ok(null);
  const { updatedAt } = event.details;
  const own = typeof updatedAt === "number" && updatedAt <= (row.storedAt ?? NEVER_STORED);
  if (!own && row.attempts >= maxAttempts) return ok(leftAlone(row));
  const job = await db.findOne<JobRow>(JOBS, { id: row.jobId });
  if (isErr(job)) return job;
  if (job.value?.phase === "cancelled") return ok({ state: "settled", ...(row.pass === "relink" ? {} : { outcome: "cancelled" as const }) });
  return ok({ state: "pending", generation: row.generation + 1, runId: null, attempts: own ? row.attempts - 1 : row.attempts });
}
