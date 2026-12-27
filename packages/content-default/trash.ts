import type {
  ContentError,
  ContentModel,
  FieldDefinition,
  FieldType,
} from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { DetachedTranslation } from "@michaelthielemann/kestrel-contracts/detachedTranslations";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Document, Persistence, Schema, StoredValue } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { ContentReason } from "./reasons.ts";
import { BASED_ON, CHANGED, hasContent, hasStamp, isStored, numberOrNull, stampColumn, TIME_UNKNOWN } from "./state.ts";
import { languageOf, placed, type FieldForm, type Places, type PlacedEntry } from "./trash.places.ts";

/** The persistence collection that holds the trashed entries; no content type may take its name. */
export const TRASH_COLLECTION = "content_trash";

/** The most entry ids one select, restore or purge takes. */
export const TRASH_MAX_IDS = 200;

const DAY_MS = 86_400_000;
const PAGE = 500;

const SCALAR_TEXT_LIMIT = 300;
const NO_PARENT = "";
const NO_LOCALE = "";
const DELETION = /^(.+)@([0-9]+)$/;

interface Stamps {
  changedAt: number | null;
  basedOn: number | null;
}

/** The secondary indexes of {@link TRASH_COLLECTION}: the list of a type, the entries that belong to a document, the expiry sweep, and the entry of one deletion. */
export const TRASH_INDEXES: readonly (readonly string[])[] = [
  ["type", "parentEntry", "deletedAt"],
  ["parentEntry"],
  ["type", "expiresAt"],
  ["type", "documentId", "version"],
];

/** The persistence schema of {@link TRASH_COLLECTION}. */
export const TRASH_SCHEMA: Schema = {
  type: "string",
  documentId: "string",
  version: "number",
  kind: "string",
  locale: "string",
  parentEntry: "string",
  fields: "json",
  forms: "json",
  stored: "json",
  deletedAt: "number",
  expiresAt: "number",
  deletedById: "string",
  deletedByName: "string",
  changedAt: "number",
  basedOn: "number",
};

/** Who deleted: the identity of the run, or `null` members for a run without one. */
export interface TrashActor {
  id: string | null;
  name: string | null;
}

/**
 * One trashed piece of a document. A `document` entry holds the fields that belong to no locale and the fields of
 * the first locale; every further locale is a `translation` entry that names the document entry as `parentEntry`.
 * A `translation` entry without a parent is a translation that was taken from a stored document.
 */
export interface TrashEntry {
  id: string;
  type: string;
  documentId: string;
  kind: "document" | "translation";
  /** The locale the entry holds; `null` for a type without localized fields. */
  locale: string | null;
  /** The id of the `document` entry whose deletion left this translation, or `null`. */
  parentEntry: string | null;
  /** The stored values in the form a write takes: for a document every field, for a translation the localized fields of its locale. */
  fields: Record<string, unknown>;
  /** What each of `fields` was then; one that is not listed counts as what it is now, or was last. */
  forms: Record<string, FieldForm>;
  /** What the document held in fields the site did not declare any more, as `readUndeclared` answers it: with a translation what belongs to its locale, all else with the document. In no answer. */
  stored: Record<string, StoredValue>;
  deletedAt: number;
  expiresAt: number;
  deletedBy: TrashActor;
  /** The translation state the locale had when it was trashed: its change time and the default-locale change time it was based on; `null` where none was recorded, 0 for a time that is not known. */
  stamps: { changedAt: number | null; basedOn: number | null };
}

/** What the trash lists of an entry: its identity, when it goes, and the plain values of its fields, without `json` and `richtext`. */
export interface TrashItem extends Omit<TrashEntry, "fields" | "forms" | "stored" | "parentEntry" | "stamps"> {
  fields: Record<string, unknown>;
  /** The entries of the other locales of a deleted document, which go with it. */
  translations: Array<{ id: string; locale: string | null }>;
}

/** The part of an entry the steps behind a selection need. */
export interface TrashRef {
  id: string;
  type: string;
  documentId: string;
  kind: "document" | "translation";
  locale: string | null;
  /** The `document` entry it goes with, whose deletion left it; `null` for one a list shows by itself. */
  parentEntry: string | null;
}

/** A translation of a restored document that is still in the trash, with when it goes for good. */
export interface LeftTranslation extends DetachedTranslation {
  expiresAt: number;
}

/** The entries a selection names, and the ids it left out with the reason. */
export interface TrashSelection {
  entries: TrashRef[];
  skipped: Array<{ id: string; reason: string }>;
}

/** The trash of `content/default`: neither it nor its storage is part of `content@1`. */
export interface ContentTrash {
  retentionDays: number;
  /** Whether an entry records who deleted it; without it every entry's `deletedBy` is `{ id: null, name: null }`. */
  recordsActor: boolean;
  /** Keeps the stored document `id` of `type`, every locale of it, as entries; the document stays until it is removed. */
  trash(type: string, id: string, by: TrashActor): Promise<Result<TrashRef, ContentError>>;
  /** Keeps the localized fields of one locale of a stored document as an entry, also when every text of it was emptied; `null` when nothing was stored in the locale. */
  trashTranslation(
    type: string,
    id: string,
    locale: string,
    by: TrashActor,
  ): Promise<Result<TrashRef | null, ContentError>>;
  /** One page of the entries, newest first, translations taken from a stored document included. */
  list(
    type: string,
    options?: { limit?: number; offset?: number },
  ): Promise<Result<{ items: TrashItem[]; total: number }, ContentError>>;
  read(id: string): Promise<Result<TrashEntry | null, ContentError>>;
  /** The entry `address` names: by its own id, or a deleted document of `type` as `<document id>@<updatedAt>`, the version it was deleted in. */
  find(type: string, address: string): Promise<Result<TrashEntry | null, ContentError>>;
  /** Where the values of `entry` go when it is written back, as the site and its database are now. */
  place(entry: TrashEntry): Promise<Result<PlacedEntry, ContentError>>;
  /** Writes what `place` gave a place beside the schema into the stored document of `entry`, and keeps what belongs to other languages as entries of their own that name it as their parent. */
  writeBack(entry: TrashEntry, places: PlacedEntry): Promise<Result<void, ContentError>>;
  /** Removes the entry; the entries of a document's other locales stay, no longer belong to it and are answered in the order of the model's locales. */
  drop(id: string): Promise<Result<LeftTranslation[], ContentError>>;
  select(type: string, ids: readonly string[]): Promise<Result<TrashSelection, ContentError>>;
  selectAll(type: string): Promise<Result<TrashSelection, ContentError>>;
  selectExpired(type: string): Promise<Result<TrashSelection, ContentError>>;
  /** Removes the entries for good. */
  purge(ids: readonly string[]): Promise<Result<number, ContentError>>;
  /** The number of entries of `type` that a list shows. */
  count(type: string): Promise<Result<number, ContentError>>;
  /**
   * Sets the translation stamps of the locale of `entry` on the stored document back to the ones it kept, without touching
   * content or `updatedAt`. A write that brings a locale back states it as up to date like any save; this restores what
   * it stated before, so restoring is not a confirmation. Where the entry kept no change time although `fields`, the values
   * that came back, say that the locale was stored, it is set to 0, so that the locale stays when an empty text of it became `null`.
   * A type without a localized field that is no choice is left as it is.
   */
  restoreStamps(
    entry: Pick<TrashEntry, "type" | "documentId" | "locale" | "stamps">,
    fields: Readonly<Record<string, unknown>>,
  ): Promise<Result<void, ContentError>>;
  /** Clears the recorded deleter of every entry that names `userId`; answers how many entries it changed. */
  anonymizeActor(userId: string): Promise<Result<number, ContentError>>;
}

interface Row extends Document {
  type: string;
  documentId: string;
  version: number | null;
  kind: string;
  locale: string;
  parentEntry: string;
  fields: Record<string, unknown>;
  forms: Record<string, FieldForm> | null;
  stored: Record<string, StoredValue> | null;
  deletedAt: number;
  expiresAt: number;
  deletedById: string;
  deletedByName: string;
  changedAt: number | null;
  basedOn: number | null;
}

interface Held {
  fields: Record<string, unknown>;
  undeclared: Record<string, StoredValue>;
}

const PLAIN_TYPES: ReadonlySet<FieldType> = new Set(["text", "slug", "enum", "number", "boolean", "date", "ref"]);

function entryOf(row: Row, recordsActor: boolean): TrashEntry {
  return {
    id: row.id,
    type: row.type,
    documentId: row.documentId,
    kind: row.kind === "translation" ? "translation" : "document",
    locale: row.locale === NO_LOCALE ? null : row.locale,
    parentEntry: row.parentEntry === NO_PARENT ? null : row.parentEntry,
    fields: row.fields,
    forms: row.forms ?? {},
    stored: row.stored ?? {},
    deletedAt: row.deletedAt,
    expiresAt: row.expiresAt,
    stamps: { changedAt: numberOrNull(row.changedAt), basedOn: numberOrNull(row.basedOn) },
    deletedBy: recordsActor
      ? {
          id: row.deletedById === "" ? null : row.deletedById,
          name: row.deletedByName === "" ? null : row.deletedByName,
        }
      : { id: null, name: null },
  };
}

function refOf(row: Row): TrashRef {
  return {
    id: row.id,
    type: row.type,
    documentId: row.documentId,
    kind: row.kind === "translation" ? "translation" : "document",
    locale: row.locale === NO_LOCALE ? null : row.locale,
    parentEntry: row.parentEntry === NO_PARENT ? null : row.parentEntry,
  };
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

/** What the trash asks about the site when it finds the place of a value. */
export type TrashPlaces = Pick<Places, "ledger" | "accepts">;

/** The options of `createContentDefault` that switch the trash on and set what it records. */
export interface TrashOptions {
  /** Keeps what `content.trash` and `content.trashTranslation` take out of a document for this many days; without it the module has no trash. */
  trashRetentionDays?: number;
  /** Records who deleted what the trash keeps; default `false`, so an entry names no one. */
  trashRecordsActor?: boolean;
}

export async function createContentTrash(
  model: ContentModel,
  db: Persistence,
  now: () => number,
  retentionDays: number,
  recordsActor: boolean,
  places: TrashPlaces,
): Promise<ContentTrash> {
  const prepared = await db.ensureCollection(TRASH_COLLECTION, TRASH_SCHEMA, { indexes: TRASH_INDEXES });
  if (isErr(prepared)) throw new Error(`content/default: cannot prepare the trash: ${prepared.error.message}`);
  if (!recordsActor) {
    const cleared = await db.updateMany(
      TRASH_COLLECTION,
      { deletedById: { ne: "" } },
      { deletedById: "", deletedByName: "" },
    );
    if (isErr(cleared))
      throw new Error(`content/default: cannot clear the recorded deleters of the trash: ${cleared.error.message}`);
  }

  const locales = model.locales ?? [];
  const defaultLocale = model.defaultLocale;

  const typeOf = (name: string) => {
    const type = Object.hasOwn(model.types, name) ? model.types[name] : undefined;
    if (type === undefined) throw new Error(`content/default: unknown type "${name}"`);
    return type;
  };
  const definition = (raw: FieldType | FieldDefinition): FieldDefinition =>
    contentFieldDefinition(boundaryCast<FieldType | FieldDefinition>(raw, "host"));

  const present = (value: unknown): boolean => value !== undefined && value !== null;

  const split = (
    typeName: string,
    row: Document,
  ): { shared: Record<string, unknown>; byLocale: Map<string, Record<string, unknown>> } => {
    const shared: Record<string, unknown> = {};
    const byLocale = new Map<string, Record<string, unknown>>();
    for (const [field, raw] of Object.entries(typeOf(typeName).fields)) {
      const def = definition(raw);
      if (!def.localized) {
        if (present(row[field])) shared[field] = row[field];
        continue;
      }
      for (const locale of locales) {
        const value = row[localizedColumn(field, locale)];
        if (!present(value)) continue;
        const fields = byLocale.get(locale) ?? {};
        fields[field] = value;
        byLocale.set(locale, fields);
      }
    }
    return { shared, byLocale };
  };

  const rowOf = (
    typeName: string,
    stored: Document,
    kind: "document" | "translation",
    locale: string | null,
    parentEntry: string,
    { fields, undeclared }: Held,
    at: number,
    by: TrashActor,
  ): Omit<Row, "id"> => ({
    type: typeName,
    documentId: stored.id,
    version: numberOrNull(stored.updatedAt),
    kind,
    locale: locale ?? NO_LOCALE,
    parentEntry,
    fields,
    forms: formsOf(typeName, Object.keys(fields)),
    stored: undeclared,
    deletedAt: at,
    expiresAt: at + retentionDays * DAY_MS,
    deletedById: recordsActor ? (by.id ?? "") : "",
    deletedByName: recordsActor ? (by.name ?? "") : "",
    ...stampsFrom(stored, locale),
  });

  const formsOf = (typeName: string, fields: readonly string[]): Record<string, FieldForm> => {
    const declared = typeOf(typeName).fields;
    return Object.fromEntries(
      fields.map((field) => {
        const { type, localized = false } = definition(
          boundaryCast<FieldType | FieldDefinition>(declared[field], "host"),
        );
        return [field, { type, localized }];
      }),
    );
  };

  const undeclaredOf = async (
    typeName: string,
    id: string,
    languages: readonly string[],
  ): Promise<Result<(locale: string | null) => Record<string, StoredValue>, ContentError>> => {
    const read = await db.readUndeclared(typeName, id);
    if (isErr(read)) return read;
    const values = Object.entries(read.value).map(([name, value]) => ({
      name,
      value,
      language: languageOf(name, languages) ?? null,
    }));
    return ok((locale) =>
      Object.fromEntries(values.flatMap(({ name, value, language }) => (language === locale ? [[name, value]] : []))),
    );
  };

  const stampsFrom = (row: Document, locale: string | null): Stamps =>
    locale === null
      ? { changedAt: null, basedOn: null }
      : {
          changedAt: numberOrNull(row[stampColumn(CHANGED, locale)]),
          basedOn: numberOrNull(row[stampColumn(BASED_ON, locale)]),
        };

  const plain = (typeName: string, fields: Record<string, unknown>): Record<string, unknown> => {
    const declared = typeOf(typeName).fields;
    const out: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(fields)) {
      const raw = Object.hasOwn(declared, field) ? declared[field] : undefined;
      if (raw === undefined || !PLAIN_TYPES.has(definition(raw).type)) continue;
      out[field] =
        typeof value === "string" && value.length > SCALAR_TEXT_LIMIT ? `${value.slice(0, SCALAR_TEXT_LIMIT)}…` : value;
    }
    return out;
  };

  const selection = async (filter: Record<string, unknown>): Promise<Result<TrashRef[], ContentError>> => {
    const found: { ref: TrashRef; deletedAt: number }[] = [];
    const walked = await eachPage<Row>(db, TRASH_COLLECTION, { filter, pageSize: PAGE }, (rows) => {
      for (const row of rows) found.push({ ref: refOf(row), deletedAt: row.deletedAt });
      return ok();
    });
    if (isErr(walked)) return walked;
    return ok(found.sort((a, b) => b.deletedAt - a.deletedAt).map(({ ref }) => ref));
  };

  const entryWith = async (filter: Record<string, unknown>): Promise<Result<TrashEntry | null, ContentError>> => {
    const row = await db.findOne<Row>(TRASH_COLLECTION, filter);
    if (isErr(row)) return row;
    return ok(row.value === null ? null : entryOf(row.value, recordsActor));
  };
  const read = (id: string): Promise<Result<TrashEntry | null, ContentError>> => entryWith({ id });

  return {
    retentionDays,
    recordsActor,

    async trash(typeName, id, by) {
      if (typeOf(typeName).kind !== "multi")
        throw new Error(`content/default: trash() is only for multi types, "${typeName}" is single`);
      const found = await db.findOne<Document>(typeName, { id });
      if (isErr(found)) return found;
      if (found.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
      const stored = found.value;
      const { shared, byLocale } = split(typeName, stored);
      const held = locales.filter((locale) => byLocale.has(locale) || hasStamp(stored, locale));
      const first = held.includes(defaultLocale ?? "") ? defaultLocale : held[0];
      const own =
        first ??
        (Object.values(typeOf(typeName).fields).some((raw) => definition(raw).localized)
          ? (defaultLocale ?? locales[0])
          : undefined);
      const others = held.filter((locale) => locale !== own);
      const undeclared = await undeclaredOf(typeName, id, others);
      if (isErr(undeclared)) return undeclared;
      const at = now();
      const document = await db.createOne<Row>(
        TRASH_COLLECTION,
        rowOf(
          typeName,
          stored,
          "document",
          own ?? null,
          NO_PARENT,
          {
            fields: { ...shared, ...(own === undefined ? {} : (byLocale.get(own) ?? {})) },
            undeclared: undeclared.value(null),
          },
          at,
          by,
        ),
      );
      if (isErr(document)) return document;
      if (others.length > 0) {
        const translations = await db.createMany<Row>(
          TRASH_COLLECTION,
          others.map((locale) =>
            rowOf(
              typeName,
              stored,
              "translation",
              locale,
              document.value.id,
              { fields: byLocale.get(locale) ?? {}, undeclared: undeclared.value(locale) },
              at,
              by,
            ),
          ),
        );
        if (isErr(translations)) return translations;
      }
      return ok(refOf(document.value));
    },

    async trashTranslation(typeName, id, locale, by) {
      typeOf(typeName);
      if (!locales.includes(locale)) return err(failure("VALIDATION", `content/default: unknown locale "${locale}"`));
      const found = await db.findOne<Document>(typeName, { id });
      if (isErr(found)) return found;
      if (found.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
      const fields = split(typeName, found.value).byLocale.get(locale) ?? {};
      const beside = await undeclaredOf(typeName, id, [locale]);
      if (isErr(beside)) return beside;
      const undeclared = beside.value(locale);
      if (Object.keys(fields).length === 0 && Object.keys(undeclared).length === 0 && !hasStamp(found.value, locale))
        return ok(null);
      const created = await db.createOne<Row>(
        TRASH_COLLECTION,
        rowOf(typeName, found.value, "translation", locale, NO_PARENT, { fields, undeclared }, now(), by),
      );
      if (isErr(created)) return created;
      return ok(refOf(created.value));
    },

    async list(typeName, options = {}) {
      typeOf(typeName);
      const page = await db.findMany<Row>(
        TRASH_COLLECTION,
        { type: typeName, parentEntry: NO_PARENT },
        {
          sort: { deletedAt: "desc", id: "asc" },
          withTotal: true,
          ...(options.limit === undefined ? {} : { limit: options.limit }),
          ...(options.offset === undefined ? {} : { offset: options.offset }),
        },
      );
      if (isErr(page)) return page;
      const ids = page.value.items.map((row) => row.id);
      const siblings =
        ids.length === 0
          ? ok({ items: [] as Row[] })
          : await db.findMany<Row>(TRASH_COLLECTION, { parentEntry: { in: ids } }, { withTotal: false });
      if (isErr(siblings)) return siblings;
      const items = page.value.items.map((row): TrashItem => {
        const entry = entryOf(row, recordsActor);
        return {
          id: entry.id,
          type: entry.type,
          documentId: entry.documentId,
          kind: entry.kind,
          locale: entry.locale,
          fields: plain(typeName, entry.fields),
          deletedAt: entry.deletedAt,
          expiresAt: entry.expiresAt,
          deletedBy: entry.deletedBy,
          translations: siblings.value.items
            .filter((sibling) => sibling.parentEntry === row.id)
            .map((sibling) => ({ id: sibling.id, locale: sibling.locale === NO_LOCALE ? null : sibling.locale })),
        };
      });
      return ok({ items, total: page.value.total });
    },

    read,

    async find(typeName, address) {
      const own = await read(address);
      if (isErr(own) || own.value !== null) return own;
      const [, documentId, version] = DELETION.exec(address) ?? [];
      if (documentId === undefined) return ok(null);
      return entryWith({ type: typeName, documentId, version: Number(version), kind: "document" });
    },

    async place(entry) {
      typeOf(entry.type);
      const names = await db.undeclaredFields(entry.type);
      if (isErr(names)) return names;
      const found = { model, ...places, undeclared: new Set(names.value), taken: new Set<string>() };
      const there = placed(found, entry);
      const taken = await db.takenUndeclared(entry.type, entry.documentId, there.undeclared);
      if (isErr(taken)) return taken;
      return ok(taken.value.length === 0 ? there : placed({ ...found, taken: new Set(taken.value) }, entry));
    },

    async writeBack(entry, { undeclared, translations }) {
      if (Object.keys(undeclared).length > 0) {
        const written = await db.writeUndeclared(entry.type, entry.documentId, undeclared);
        if (isErr(written))
          return written.error.code === "CONFLICT"
            ? err(
                failure(
                  "CONFLICT",
                  `${entry.type}/${entry.documentId} cannot be restored: another entry took a value meanwhile that must be unique`,
                  { details: { reason: "unique" satisfies ContentReason }, hint: "restore the entry again" },
                ),
              )
            : written;
      }
      if (translations.size === 0) return ok();
      const { deletedAt, expiresAt, deletedBy } = entry;
      const kept = await db.createMany<Row>(
        TRASH_COLLECTION,
        [...translations].map(([locale, fields]) => ({
          ...rowOf(
            entry.type,
            { ...entry.stored, id: entry.documentId },
            "translation",
            locale,
            entry.id,
            { fields, undeclared: {} },
            deletedAt,
            deletedBy,
          ),
          expiresAt,
        })),
      );
      return isErr(kept) ? kept : ok();
    },

    async drop(id) {
      const siblings = await db.findMany<Row>(TRASH_COLLECTION, { parentEntry: id }, { withTotal: false });
      if (isErr(siblings)) return siblings;
      const detached = await db.updateMany(TRASH_COLLECTION, { parentEntry: id }, { parentEntry: NO_PARENT });
      if (isErr(detached)) return detached;
      const removed = await db.deleteOne(TRASH_COLLECTION, id);
      if (isErr(removed)) return removed;
      return ok(
        siblings.value.items
          .map(({ id, locale, expiresAt }) => ({ id, locale: locale === NO_LOCALE ? null : locale, expiresAt }))
          .sort((a, b) => locales.indexOf(a.locale ?? "") - locales.indexOf(b.locale ?? "")),
      );
    },

    async select(typeName, ids) {
      typeOf(typeName);
      const wanted = [...new Set(ids)];
      const found = new Map<string, TrashRef>();
      for (const block of chunks(wanted, TRASH_MAX_IDS)) {
        const rows = await db.findMany<Row>(
          TRASH_COLLECTION,
          { type: typeName, id: { in: block } },
          { withTotal: false },
        );
        if (isErr(rows)) return rows;
        for (const row of rows.value.items) found.set(row.id, refOf(row));
        const parents = [...block].filter((id) => found.has(id));
        if (parents.length > 0) {
          const children = await db.findMany<Row>(
            TRASH_COLLECTION,
            { type: typeName, parentEntry: { in: parents } },
            { withTotal: false },
          );
          if (isErr(children)) return children;
          for (const row of children.value.items) found.set(row.id, refOf(row));
        }
      }
      return ok({
        entries: [...found.values()],
        skipped: wanted.filter((id) => !found.has(id)).map((id) => ({ id, reason: "not_found" })),
      });
    },

    async selectAll(typeName) {
      typeOf(typeName);
      const refs = await selection({ type: typeName });
      return isErr(refs) ? refs : ok({ entries: refs.value, skipped: [] });
    },

    async selectExpired(typeName) {
      typeOf(typeName);
      const refs = await selection({ type: typeName, expiresAt: { lte: now() } });
      return isErr(refs) ? refs : ok({ entries: refs.value, skipped: [] });
    },

    async purge(ids) {
      let removed = 0;
      for (const block of chunks([...new Set(ids)], TRASH_MAX_IDS)) {
        const count = await db.deleteMany(TRASH_COLLECTION, { id: { in: block } });
        if (isErr(count)) return count;
        removed += count.value;
      }
      return ok(removed);
    },

    async count(typeName) {
      typeOf(typeName);
      return db.count(TRASH_COLLECTION, { type: typeName, parentEntry: NO_PARENT });
    },

    async restoreStamps({ type: typeName, documentId, locale, stamps }, fields) {
      const type = typeOf(typeName);
      if (defaultLocale === undefined || !hasContent(type.fields) || locale === null || !locales.includes(locale))
        return ok(undefined);
      const changedAt =
        stamps.changedAt ??
        (isStored(
          type,
          Object.fromEntries(Object.entries(fields).map(([name, value]) => [localizedColumn(name, locale), value])),
          locale,
        )
          ? TIME_UNKNOWN
          : null);
      const patch = {
        [stampColumn(CHANGED, locale)]: changedAt,
        ...(locale === defaultLocale ? {} : { [stampColumn(BASED_ON, locale)]: stamps.basedOn }),
      };
      const updated = await db.updateOne<Document>(typeName, documentId, patch);
      if (isErr(updated)) return updated;
      return ok(undefined);
    },

    async anonymizeActor(userId) {
      return db.updateMany(TRASH_COLLECTION, { deletedById: userId }, { deletedById: "", deletedByName: "" });
    },
  };
}
