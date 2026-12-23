import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { isEmptyValue } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { primaries, targetKey } from "./plan.ts";
import { compactRows, incomingData, type CompactRow } from "./rows.ts";
import { ENTRIES, type EntryCheck, type EntryRow, type JobRow } from "./store.ts";

type Verdict = Pick<EntryCheck, "status" | "existingId" | "reason">;

async function compared(content: Content, collection: string, existingId: string, locale: string | null, data: Record<string, unknown>): Promise<Result<Verdict | null, KestrelError>> {
  const changed: Verdict = { status: "changed", existingId, reason: "differs" };
  const at = locale === null ? {} : { locale };
  const stored = await content.get(collection, existingId, at);
  if (isErr(stored)) return causedOutsideEntry(stored.error) ? stored : ok(changed);
  const document = stored.value;
  if (document === null) return ok(null);
  const valid = content.validate(collection, data, "update", at);
  const given = valid.ok ? valid.data : data;
  const differing = Object.keys(given).filter((field) => !deepEqual(given[field] ?? null, document[field] ?? null));
  if (differing.length === 0) return ok({ status: "unchanged", existingId });
  const localized = Object.entries(content.model().types[collection]?.fields ?? {}).flatMap(([field, raw]) => (contentFieldDefinition(raw).localized === true ? [field] : []));
  const empty = localized.every((field) => isEmptyValue(document[field]));
  return ok(empty && differing.every((field) => localized.includes(field)) ? { status: "new" } : changed);
}

function rejudged({ path, refs, incomplete }: EntryCheck, verdict: Verdict, existingId: string): EntryCheck {
  const free = path?.conflict?.id === existingId ? { ...path, conflict: null } : path;
  return {
    ...(free !== undefined && free.conflict !== null ? { status: "conflict", existingId, reason: "path" } : verdict),
    ...(free === undefined ? {} : { path: free }),
    ...(refs === undefined ? {} : { refs }),
    ...(incomplete === undefined || verdict.status === "unchanged" ? {} : { incomplete }),
  };
}

/**
 * The entries of a finished check pass, every language judged against the document it is written to. The check compares
 * a language with what is stored under its own id; where the first entry of the document stands for another stored
 * document, found by a unique field, the other languages are compared with that one: `unchanged` when it holds the same
 * values, `new` when it holds nothing in this language and no field all languages share would change, `conflict` when a
 * unique value or the path belongs to yet another document, else `changed`. The new verdicts are stored with the entries.
 */
export async function judgedRows(db: Persistence, content: Content | undefined, job: JobRow, now: () => number): Promise<Result<CompactRow[], KestrelError>> {
  const read = await compactRows(db, job, false);
  if (isErr(read) || content === undefined) return read;
  const firsts = primaries(read.value);
  const judge = async (row: CompactRow, existingId: string): Promise<Result<Verdict | null, KestrelError>> => {
    if (row.check?.existingId !== undefined) return ok({ status: "conflict", existingId, reason: "unique" });
    const entry = await db.findOne<EntryRow>(ENTRIES, { id: row.id });
    if (isErr(entry)) return entry;
    return entry.value === null || row.collection === null ? ok(null) : compared(content, row.collection, existingId, row.locale, incomingData(job, entry.value));
  };
  const rows: CompactRow[] = [];
  for (const row of read.value) {
    const existingId = row.area === "content" ? firsts.get(targetKey(row) ?? "")?.check?.existingId : undefined;
    const settled = row.check === null || row.check.status === "invalid" || existingId === undefined || row.check.existingId === existingId;
    const verdict = settled ? ok(null) : await judge(row, existingId);
    if (isErr(verdict)) return verdict;
    if (row.check === null || existingId === undefined || verdict.value === null) {
      rows.push(row);
      continue;
    }
    const check = rejudged(row.check, verdict.value, existingId);
    const updated = await db.updateOne<EntryRow>(ENTRIES, row.id, { check, updatedAt: now() });
    if (isErr(updated)) return updated;
    rows.push({ ...row, check });
  }
  return ok(rows);
}
