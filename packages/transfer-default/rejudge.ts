import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createPacer, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Completeness, UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import { isEmptyValue } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { undeclaredLoss } from "@michaelthielemann/kestrel-contracts/helpers/undeclared-loss";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { declaredData } from "./declaredData.ts";
import { primaries, targetKey } from "./plan.ts";
import { compactRows, incomingData, type CompactRow } from "./rows.ts";
import { ENTRIES, type EntryCheck, type EntryRow, type JobRow } from "./store.ts";

type Verdict = Pick<EntryCheck, "status" | "existingId" | "matches" | "reason" | "undeclared">;

/**
 * What importing `data` into the stored `document`, read in `locale`, means for its texts: `unchanged` when it holds the
 * same values and `data` would not store the language first, `new` when it holds nothing in this language and no field all
 * languages share would change, else `changed`. Without `contentLocales` nothing tells whether the language was stored, and
 * the same values are `unchanged`.
 */
export async function comparedWith(
  {
    content,
    contentLocales,
  }: { content: Pick<Content, "model" | "validate">; contentLocales?: ContentLocales | undefined },
  collection: string,
  locale: string | null,
  data: Record<string, unknown>,
  document: ContentDocument,
): Promise<Result<"new" | "unchanged" | "changed", KestrelError>> {
  const valid = content.validate(collection, data, "update", locale === null ? {} : { locale });
  const given = valid.ok ? valid.data : data;
  const differing = Object.keys(given).filter((field) => !deepEqual(given[field] ?? null, document[field] ?? null));
  const definitions = Object.entries(content.model().types[collection]?.fields ?? {}).map(([field, raw]) => ({
    field,
    ...contentFieldDefinition(raw),
  }));
  const localized = definitions.flatMap(({ field, localized }) => (localized === true ? [field] : []));
  const empty = localized.every((field) => isEmptyValue(document[field]));
  if (differing.length > 0)
    return ok(empty && differing.every((field) => localized.includes(field)) ? "new" : "changed");
  const mayStoreFirst =
    empty &&
    locale !== null &&
    document._translations?.[locale] === false &&
    definitions.some(
      ({ field, type, localized }) => localized === true && type !== "enum" && Object.hasOwn(given, field),
    );
  if (!mayStoreFirst || contentLocales === undefined) return ok("unchanged");
  const stored = await contentLocales.storedLocales(collection, document.id);
  return isErr(stored) ? stored : ok(stored.value?.includes(locale) === true ? "unchanged" : "new");
}

function rejudged(
  { path, refs, incomplete, undeclaredInFile }: EntryCheck,
  verdict: Verdict,
  existingId?: string,
  inFile: UndeclaredLoss | null = undeclaredInFile ?? null,
): EntryCheck {
  const free = existingId !== undefined && path?.conflict?.id === existingId ? { ...path, conflict: null } : path;
  return {
    ...(existingId !== undefined && free !== undefined && free.conflict !== null
      ? {
          status: "conflict",
          existingId,
          reason: "path",
          ...(verdict.undeclared === undefined ? {} : { undeclared: verdict.undeclared }),
        }
      : verdict),
    ...(free === undefined ? {} : { path: free }),
    ...(refs === undefined ? {} : { refs }),
    ...(inFile === null ? {} : { undeclaredInFile: inFile }),
    ...(incomplete === undefined || verdict.status === "unchanged" || verdict.matches !== undefined
      ? {}
      : { incomplete }),
  };
}

/**
 * The entries of a finished check pass, every language judged against the document it is written to. The check compares
 * a language with what is stored under its own id; where the first entry of the document stands for another stored
 * document, found by a unique field, the other languages are compared with that one: `unchanged` when it holds the same
 * values, `new` when it holds nothing in this language and no field all languages share would change, `conflict` when a
 * unique value or the path belongs to yet another document, else `changed`. Where the first entry matches several
 * documents, the other languages are a `conflict` with the same ones. The new verdicts are stored with the entries.
 */
export async function judgedRows(
  db: Persistence,
  {
    content,
    contentLocales,
    completeness,
  }: { content?: Content; contentLocales?: ContentLocales; completeness?: Completeness },
  job: JobRow,
  now: () => number,
  pace: Pace = createPacer(),
): Promise<Result<CompactRow[], KestrelError>> {
  const read = await compactRows(db, job, false, pace);
  if (isErr(read) || content === undefined) return read;
  const firsts = primaries(read.value);
  const judge = async (row: CompactRow): Promise<Result<Pick<EntryRow, "check" | "storedAt"> | null, KestrelError>> => {
    const first = row.area === "content" ? firsts.get(targetKey(row) ?? "") : undefined;
    const { collection, check, locale } = row;
    if (first === undefined || first === row || collection === null || check === null || check.status === "invalid")
      return ok(null);
    const { existingId, matches } = first.check ?? {};
    if (matches !== undefined)
      return ok({ check: rejudged(check, { status: "conflict", matches, reason: "unique" }), storedAt: null });
    if (existingId === undefined || check.existingId === existingId) return ok(null);
    const stored = await content.get(collection, existingId, locale === null ? {} : { locale });
    if (isErr(stored))
      return causedOutsideEntry(stored.error)
        ? stored
        : ok({
            check: rejudged(check, { status: "changed", existingId, reason: "differs" }, existingId),
            storedAt: null,
          });
    if (stored.value === null) return ok(null);
    const storedAt = stored.value.updatedAt;
    if (check.existingId !== undefined || check.matches !== undefined)
      return ok({ check: rejudged(check, { status: "conflict", existingId, reason: "unique" }, existingId), storedAt });
    const entry = await db.findOne<EntryRow>(ENTRIES, { id: row.id });
    if (isErr(entry)) return entry;
    if (entry.value === null) return ok(null);
    const { data, inFile } = declaredData(completeness, collection, incomingData(job, entry.value), stored.value);
    const compared = await comparedWith({ content, contentLocales }, collection, locale, data, stored.value);
    if (isErr(compared)) return compared;
    const status = compared.value;
    const loss = status === "changed" ? undeclaredLoss(completeness, collection, stored.value, data) : null;
    const verdict: Verdict =
      status === "changed"
        ? { status, existingId, reason: "differs", ...(loss === null ? {} : { undeclared: loss }) }
        : status === "unchanged"
          ? { status, existingId }
          : { status };
    return ok({ check: rejudged(check, verdict, existingId, inFile ?? null), storedAt });
  };
  const rows: CompactRow[] = [];
  for (const row of read.value) {
    await pace();
    const judged = await judge(row);
    if (isErr(judged)) return judged;
    if (judged.value !== null) {
      const updated = await db.updateOne<EntryRow>(ENTRIES, row.id, { ...judged.value, updatedAt: now() });
      if (isErr(updated)) return updated;
    }
    rows.push(judged.value === null ? row : { ...row, check: judged.value.check });
  }
  return ok(rows);
}
