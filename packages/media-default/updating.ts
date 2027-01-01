import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Runtime } from "./runtime.ts";
import type { ItemPatch, Media, MediaError, MediaItem, TextField, Texts } from "./types.ts";
import { COLLECTION, LIVE, REMOVING, TEXT_FIELDS, TRASHED, UPDATE_ATTEMPTS } from "./constants.ts";
import { checkPlainText, keyFor, nextUpdatedAt, parseProvenance } from "./helpers.ts";
import { checkFilename, namedFolder } from "./limits.ts";
import { nextTextOrigins, parseTextOriginPatch } from "./textOrigin.ts";
import { correctFileName, safeName } from "./names.ts";
import { isShortened } from "./uploadedNames.ts";
import type { MediaReason } from "./reasons.ts";

export function createUpdating(rt: Runtime) {
  const { db, now } = rt.env;

  const stale = (id: string, updatedAt: number): KestrelError<"CONFLICT"> =>
    failure("CONFLICT", `media/${id} was changed since it was read, so nothing was stored`, {
      details: { reason: "stale" satisfies MediaReason, updatedAt },
    });

  const renamedShorter = ({ filename }: ItemPatch): boolean =>
    filename !== undefined && isShortened(correctFileName(filename));

  const versionOf = (row: Document): number => boundaryCast<number>(row.updatedAt ?? row.createdAt, "host");

  const fieldsOf = async (
    existing: Document,
    patch: ItemPatch,
    key: string,
  ): Promise<Result<Record<string, unknown>, MediaError>> => {
    const fields: Record<string, unknown> = { updatedAt: nextUpdatedAt(now(), versionOf(existing)) };
    if (patch.filename !== undefined) {
      const named = checkFilename(patch.filename, boundaryCast<string>(existing.filename, "host"));
      if (isErr(named)) return named;
      fields.filename = safeName(patch.filename);
    }
    if (patch.folder !== undefined) {
      const clean = await namedFolder(rt, patch.folder, "folder");
      if (isErr(clean)) return clean;
      fields.folder = clean.value;
    }
    if (patch.provenance !== undefined) {
      const parsed = parseProvenance(patch.provenance, existing.provenance);
      if (isErr(parsed)) return parsed;
      fields.provenance = parsed.value;
    }
    for (const field of TEXT_FIELDS) {
      const value = patch[field];
      if (value === undefined) continue;
      if (value !== null && typeof value !== "string")
        return err(failure("VALIDATION", `media/default: ${field} must be a string or null`));
      if (typeof value === "string") {
        const plain = checkPlainText(field, value);
        if (isErr(plain)) return plain;
      }
      const texts: Texts = { ...(boundaryCast<Texts | null | undefined>(existing[field], "host") ?? {}) };
      if (value === null || value === "") delete texts[key];
      else texts[key] = value;
      fields[field] = texts;
    }
    const origins = parseTextOriginPatch(
      patch.textOrigin,
      TEXT_FIELDS,
      Object.fromEntries(TEXT_FIELDS.map((field) => [field, patch[field]])),
    );
    if (isErr(origins)) return origins;
    const changed = Object.fromEntries(
      TEXT_FIELDS.flatMap((field) => {
        const value = patch[field];
        return value === undefined ? [] : [[field, value]];
      }),
    );
    if (Object.keys(changed).length > 0)
      fields.textOrigin = nextTextOrigins(existing.textOrigin, key, changed, origins.value);
    if (patch.filename === undefined && patch.folder === undefined) return ok(fields);
    const nextFolder =
      boundaryCast<string | undefined>(fields.folder, "host") ?? boundaryCast<string>(existing.folder, "host");
    const nextName =
      boundaryCast<string | undefined>(fields.filename, "host") ?? boundaryCast<string>(existing.filename, "host");
    const nextLocation = keyFor(nextFolder, nextName);
    if (nextLocation === existing.location) return ok(fields);
    const free = await rt.locations.assertFreeLocation(nextLocation, existing.id, renamedShorter(patch));
    if (isErr(free)) return free;
    const folderReady = await rt.locations.ensureFolder(nextFolder);
    if (isErr(folderReady)) return folderReady;
    return ok({ ...fields, location: nextLocation });
  };

  const change = async (
    id: string,
    locale: string | undefined,
    patchOf: (stored: MediaItem) => ItemPatch | null,
    expected?: number,
  ): Promise<Result<MediaItem | null, MediaError>> => {
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
      const found = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(found)) return found;
      const existing = found.value;
      if (existing === null) return ok(null);
      if (existing.status === REMOVING) {
        const finished = await rt.holds.deleteItem(id, { only: [REMOVING] });
        return isErr(finished) ? finished : ok(null);
      }
      if (existing.status === TRASHED) return ok(null);
      const key = rt.rows.localeKey(locale);
      if (isErr(key)) return key;
      if (expected !== undefined && versionOf(existing) !== expected) return err(stale(id, versionOf(existing)));
      const stored = rt.rows.resolveWith(existing, key.value);
      const patch = patchOf(stored);
      if (patch === null) return ok(stored);
      const fields = await fieldsOf(existing, patch, key.value);
      if (isErr(fields)) return fields;
      const written = await db.updateMany<Document>(
        COLLECTION,
        { id, ...LIVE, updatedAt: { eq: existing.updatedAt ?? null } },
        fields.value,
      );
      if (isErr(written))
        return written.error.details?.field === "location"
          ? err(rt.locations.locationConflict(String(fields.value.location), renamedShorter(patch)))
          : written;
      if (written.value > 0) return ok(rt.rows.resolveWith({ ...existing, ...fields.value }, key.value));
    }
    return err(
      failure(
        "TRANSIENT",
        `media/default: ${id} was not changed, because other calls changed it during each of ${UPDATE_ATTEMPTS} attempts`,
      ),
    );
  };

  const update: Media["update"] = (id, { filename, ...texts }, locale, options = {}) => {
    const patch: ItemPatch = { ...storableTexts(texts), ...(filename === undefined ? {} : { filename }) };
    return change(id, locale, () => patch, options.expectedUpdatedAt);
  };

  const importTexts: Media["importTexts"] = async (id, sent, locale) => {
    const texts = storableTexts(sent);
    let written: TextField[] = [];
    let kept: TextField[] = [];
    let same: TextField[] = [];
    const item = await change(id, locale, (stored) => {
      const given = TEXT_FIELDS.filter(
        (field) => texts[field] !== undefined && texts[field] !== null && texts[field] !== "",
      );
      written = given.filter((field) => (stored[field] ?? "") === "");
      same = given.filter((field) => stored[field] === texts[field]);
      kept = given.filter((field) => !written.includes(field) && !same.includes(field));
      if (written.length === 0) return null;
      const { textOrigin } = texts;
      const origins = isRecord(textOrigin)
        ? Object.fromEntries(Object.entries(textOrigin).filter(([field]) => written.some((name) => name === field)))
        : textOrigin;
      return { ...Object.fromEntries(written.map((field) => [field, texts[field]])), textOrigin: origins };
    });
    if (isErr(item)) return item;
    return ok(item.value === null ? null : { item: item.value, written, kept, same });
  };

  return { update, importTexts };
}
