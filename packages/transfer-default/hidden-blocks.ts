import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createPacer, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { hiddenBlockCounts } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { ExportRoute } from "./derive.ts";
import type { CompactRow } from "./rows.ts";
import type { EntryCheck } from "./store.ts";

/** Per collection a staged manifest marks with `hiddenBlocksOmitted`, the fields its file lacks the hidden blocks of. */
export function markedCollections(manifest: unknown): Map<string, string[]> {
  const marked = new Map<string, string[]>();
  const content = isRecord(manifest) && isRecord(manifest.areas) ? manifest.areas.content : undefined;
  if (!isRecord(content)) return marked;
  for (const [collection, declared] of Object.entries(content)) {
    const fields = isRecord(declared) ? declared.hiddenBlocksOmitted : undefined;
    if (Array.isArray(fields) && fields.length > 0)
      marked.set(
        collection,
        fields.filter((field): field is string => typeof field === "string"),
      );
  }
  return marked;
}

/**
 * Per collection of a staged manifest whose content export route names `blockFields`, those of the fields the
 * manifest declares as `json` fields of the collection: the fields an import with `omitHiddenBlocks` drops the
 * hidden blocks of.
 */
export function chosenBlockFields(manifest: unknown, exports: readonly ExportRoute[]): Map<string, string[]> {
  const chosen = new Map<string, string[]>();
  const content = isRecord(manifest) && isRecord(manifest.areas) ? manifest.areas.content : undefined;
  if (!isRecord(content)) return chosen;
  for (const [collection, declared] of Object.entries(content)) {
    const types = isRecord(declared) && isRecord(declared.fields) ? declared.fields : {};
    const named =
      exports.find((route) => route.area === "content" && route.collection === collection)?.blockFields ?? [];
    const fields = named.filter((field) => Object.hasOwn(types, field) && types[field] === "json");
    if (fields.length > 0) chosen.set(collection, fields);
  }
  return chosen;
}

/** Per chosen collection whose content export route names `blockFields`, those fields: the fields an export with `omitHiddenBlocks` leaves the hidden blocks out of. */
export function exportBlockFields(
  collections: readonly string[],
  exports: readonly ExportRoute[],
): Map<string, string[]> {
  const chosen = new Map<string, string[]>();
  for (const collection of collections) {
    const named =
      exports.find((route) => route.area === "content" && route.collection === collection)?.blockFields ?? [];
    if (named.length > 0) chosen.set(collection, [...named]);
  }
  return chosen;
}

/**
 * Per collection, the fields whose hidden blocks the incoming documents of a job lack: those the manifest marks and
 * those the import drops them from (`dropped`, the {@link chosenBlockFields} resolved when the check pass started).
 */
export function omittedFields(
  manifest: unknown,
  dropped: Readonly<Record<string, readonly string[]>> | null,
): Map<string, string[]> {
  const omitted = markedCollections(manifest);
  for (const [collection, fields] of Object.entries(dropped ?? {}))
    omitted.set(collection, [...new Set([...(omitted.get(collection) ?? []), ...fields])]);
  return omitted;
}

/** A marked field of a stored document with how many hidden blocks it holds; `count` is `null` when the document could not be read. */
export interface HiddenBlockFinding {
  field: string;
  count: number | null;
}

/**
 * The hidden blocks each entry of a marked collection would remove: for every entry whose verdict names a stored
 * document and is not `invalid`, the stored document in the entry's locale is read through `content@1` and its
 * marked fields counted. Only entries with at least one hidden block are answered. A read that fails because of the
 * document answers every marked field with `count: null`, so the entry needs the same consent as one with hidden
 * blocks; a failure whose cause lies outside the entry is answered as it is.
 */
export async function storedHiddenBlocks(
  content: Pick<Content, "model" | "get"> | undefined,
  rows: readonly CompactRow[],
  checkOf: (row: CompactRow) => EntryCheck | null,
  marked: ReadonlyMap<string, readonly string[]>,
  pace: Pace = createPacer(),
): Promise<Result<Map<number, HiddenBlockFinding[]>, KestrelError>> {
  const found = new Map<number, HiddenBlockFinding[]>();
  if (content === undefined || marked.size === 0) return ok(found);
  const types = content.model().types;
  for (const row of rows) {
    await pace();
    const fields = row.area === "content" && row.collection !== null ? marked.get(row.collection) : undefined;
    const check = checkOf(row);
    if (
      fields === undefined ||
      row.collection === null ||
      check === null ||
      check.status === "invalid" ||
      check.existingId === undefined
    )
      continue;
    const single = Object.hasOwn(types, row.collection) && types[row.collection]?.kind === "single";
    const stored = await content.get(
      row.collection,
      single ? undefined : check.existingId,
      row.locale === null ? {} : { locale: row.locale },
    );
    if (isErr(stored)) {
      if (causedOutsideEntry(stored.error)) return err(stored.error);
      found.set(
        row.n,
        [...new Set(fields)].map((field) => ({ field, count: null })),
      );
      continue;
    }
    if (stored.value === null) continue;
    const counts = hiddenBlockCounts(stored.value, fields);
    if (counts.length > 0) found.set(row.n, counts);
  }
  return ok(found);
}
