import type { ContentError, ContentModel, FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Document, Persistence, Schema } from "@michaelthielemann/kestrel-contracts/persistence2";

/** The persistence collection that holds the trashed entries; no content type may take its name. */
export const TRASH_COLLECTION = "content_trash";

/** The most entry ids one select, restore or purge takes. */
export const TRASH_MAX_IDS = 200;

const DAY_MS = 86_400_000;
const PAGE = 500;
const SCALAR_TEXT_LIMIT = 300;
const NO_PARENT = "";
const NO_LOCALE = "";

/** The secondary indexes of {@link TRASH_COLLECTION}: the list of a type, the entries that belong to a document, and the expiry sweep. */
export const TRASH_INDEXES: readonly (readonly string[])[] = [["type", "parentEntry", "deletedAt"], ["parentEntry"], ["type", "expiresAt"]];

/** The persistence schema of {@link TRASH_COLLECTION}. */
export const TRASH_SCHEMA: Schema = {
  type: "string",
  documentId: "string",
  kind: "string",
  locale: "string",
  parentEntry: "string",
  fields: "json",
  deletedAt: "number",
  expiresAt: "number",
  deletedById: "string",
  deletedByName: "string",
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
  deletedAt: number;
  expiresAt: number;
  deletedBy: TrashActor;
}

/** What the trash lists of an entry: its identity, when it goes, and the plain values of its fields, without `json` and `richtext`. */
export interface TrashItem extends Omit<TrashEntry, "fields" | "parentEntry"> {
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
  /** Keeps the localized fields of one locale of a stored document as an entry; `null` when the locale holds nothing. */
  trashTranslation(type: string, id: string, locale: string, by: TrashActor): Promise<Result<TrashRef | null, ContentError>>;
  /** One page of the entries, newest first, translations taken from a stored document included. */
  list(type: string, options?: { limit?: number; offset?: number }): Promise<Result<{ items: TrashItem[]; total: number }, ContentError>>;
  read(id: string): Promise<Result<TrashEntry | null, ContentError>>;
  /** Removes the entry; the entries of a document's other locales stay and no longer belong to it. */
  drop(id: string): Promise<Result<void, ContentError>>;
  select(type: string, ids: readonly string[]): Promise<Result<TrashSelection, ContentError>>;
  selectAll(type: string): Promise<Result<TrashSelection, ContentError>>;
  selectExpired(type: string): Promise<Result<TrashSelection, ContentError>>;
  /** Removes the entries for good. */
  purge(ids: readonly string[]): Promise<Result<number, ContentError>>;
  /** The number of entries of `type` that a list shows. */
  count(type: string): Promise<Result<number, ContentError>>;
  /** Clears the recorded deleter of every entry that names `userId`; answers how many entries it changed. */
  anonymizeActor(userId: string): Promise<Result<number, ContentError>>;
}

interface Row extends Document {
  type: string;
  documentId: string;
  kind: string;
  locale: string;
  parentEntry: string;
  fields: Record<string, unknown>;
  deletedAt: number;
  expiresAt: number;
  deletedById: string;
  deletedByName: string;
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
    deletedAt: row.deletedAt,
    expiresAt: row.expiresAt,
    deletedBy: recordsActor ? { id: row.deletedById === "" ? null : row.deletedById, name: row.deletedByName === "" ? null : row.deletedByName } : { id: null, name: null },
  };
}

function refOf(row: Row): TrashRef {
  return { id: row.id, type: row.type, documentId: row.documentId, kind: row.kind === "translation" ? "translation" : "document", locale: row.locale === NO_LOCALE ? null : row.locale };
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size));
  return out;
}

export function createContentTrash(model: ContentModel, db: Persistence, now: () => number, retentionDays: number, recordsActor = false): ContentTrash {
  const locales = model.locales ?? [];
  const defaultLocale = model.defaultLocale;

  const typeOf = (name: string) => {
    const type = Object.hasOwn(model.types, name) ? model.types[name] : undefined;
    if (type === undefined) throw new Error(`content/default: unknown type "${name}"`);
    return type;
  };
  const definition = (raw: FieldType | FieldDefinition): FieldDefinition => contentFieldDefinition(boundaryCast<FieldType | FieldDefinition>(raw, "host"));

  const present = (value: unknown): boolean => value !== undefined && value !== null;

  const split = (typeName: string, row: Document): { shared: Record<string, unknown>; byLocale: Map<string, Record<string, unknown>> } => {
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

  const rowOf = (typeName: string, documentId: string, kind: "document" | "translation", locale: string | null, parentEntry: string, fields: Record<string, unknown>, at: number, by: TrashActor): Omit<Row, "id"> => ({
    type: typeName,
    documentId,
    kind,
    locale: locale ?? NO_LOCALE,
    parentEntry,
    fields,
    deletedAt: at,
    expiresAt: at + retentionDays * DAY_MS,
    deletedById: recordsActor ? (by.id ?? "") : "",
    deletedByName: recordsActor ? (by.name ?? "") : "",
  });

  const plain = (typeName: string, fields: Record<string, unknown>): Record<string, unknown> => {
    const declared = typeOf(typeName).fields;
    const out: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(fields)) {
      const raw = Object.hasOwn(declared, field) ? declared[field] : undefined;
      if (raw === undefined || !PLAIN_TYPES.has(definition(raw).type)) continue;
      out[field] = typeof value === "string" && value.length > SCALAR_TEXT_LIMIT ? `${value.slice(0, SCALAR_TEXT_LIMIT)}…` : value;
    }
    return out;
  };

  const selection = async (filter: Record<string, unknown>): Promise<Result<TrashRef[], ContentError>> => {
    const refs: TrashRef[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await db.findMany<Row>(TRASH_COLLECTION, filter, { sort: { deletedAt: "desc", id: "asc" }, limit: PAGE, offset, withTotal: false });
      if (isErr(page)) return page;
      refs.push(...page.value.items.map(refOf));
      if (page.value.items.length < PAGE) return ok(refs);
    }
  };

  return {
    retentionDays,
    recordsActor,

    async trash(typeName, id, by) {
      if (typeOf(typeName).kind !== "multi") throw new Error(`content/default: trash() is only for multi types, "${typeName}" is single`);
      const found = await db.findOne<Document>(typeName, { id });
      if (isErr(found)) return found;
      if (found.value === null) return err(failure("NOT_FOUND", `${typeName}/${id} not found`));
      const { shared, byLocale } = split(typeName, found.value);
      const held = locales.filter((locale) => byLocale.has(locale));
      const first = held.includes(defaultLocale ?? "") ? defaultLocale : held[0];
      const own = first ?? (Object.values(typeOf(typeName).fields).some((raw) => definition(raw).localized) ? (defaultLocale ?? locales[0]) : undefined);
      const at = now();
      const document = await db.createOne<Row>(TRASH_COLLECTION, rowOf(typeName, id, "document", own ?? null, NO_PARENT, { ...shared, ...(own === undefined ? {} : (byLocale.get(own) ?? {})) }, at, by));
      if (isErr(document)) return document;
      const others = held.filter((locale) => locale !== own);
      if (others.length > 0) {
        const translations = await db.createMany<Row>(TRASH_COLLECTION, others.map((locale) => rowOf(typeName, id, "translation", locale, document.value.id, byLocale.get(locale) ?? {}, at, by)));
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
      const fields = split(typeName, found.value).byLocale.get(locale);
      if (fields === undefined) return ok(null);
      const created = await db.createOne<Row>(TRASH_COLLECTION, rowOf(typeName, id, "translation", locale, NO_PARENT, fields, now(), by));
      if (isErr(created)) return created;
      return ok(refOf(created.value));
    },

    async list(typeName, options = {}) {
      typeOf(typeName);
      const page = await db.findMany<Row>(TRASH_COLLECTION, { type: typeName, parentEntry: NO_PARENT }, { sort: { deletedAt: "desc", id: "asc" }, withTotal: true, ...(options.limit === undefined ? {} : { limit: options.limit }), ...(options.offset === undefined ? {} : { offset: options.offset }) });
      if (isErr(page)) return page;
      const ids = page.value.items.map((row) => row.id);
      const siblings = ids.length === 0 ? ok({ items: [] as Row[] }) : await db.findMany<Row>(TRASH_COLLECTION, { parentEntry: { in: ids } }, { withTotal: false });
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
          translations: siblings.value.items.filter((sibling) => sibling.parentEntry === row.id).map((sibling) => ({ id: sibling.id, locale: sibling.locale === NO_LOCALE ? null : sibling.locale })),
        };
      });
      return ok({ items, total: page.value.total });
    },

    async read(id) {
      const row = await db.findOne<Row>(TRASH_COLLECTION, { id });
      if (isErr(row)) return row;
      return ok(row.value === null ? null : entryOf(row.value, recordsActor));
    },

    async drop(id) {
      const detached = await db.updateMany(TRASH_COLLECTION, { parentEntry: id }, { parentEntry: NO_PARENT });
      if (isErr(detached)) return detached;
      const removed = await db.deleteOne(TRASH_COLLECTION, id);
      if (isErr(removed)) return removed;
      return ok();
    },

    async select(typeName, ids) {
      typeOf(typeName);
      const wanted = [...new Set(ids)];
      const found = new Map<string, TrashRef>();
      for (const block of chunks(wanted, TRASH_MAX_IDS)) {
        const rows = await db.findMany<Row>(TRASH_COLLECTION, { type: typeName, id: { in: block } }, { withTotal: false });
        if (isErr(rows)) return rows;
        for (const row of rows.value.items) found.set(row.id, refOf(row));
        const parents = [...block].filter((id) => found.has(id));
        if (parents.length > 0) {
          const children = await db.findMany<Row>(TRASH_COLLECTION, { type: typeName, parentEntry: { in: parents } }, { withTotal: false });
          if (isErr(children)) return children;
          for (const row of children.value.items) found.set(row.id, refOf(row));
        }
      }
      return ok({ entries: [...found.values()], skipped: wanted.filter((id) => !found.has(id)).map((id) => ({ id, reason: "not_found" })) });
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

    async anonymizeActor(userId) {
      return db.updateMany(TRASH_COLLECTION, { deletedById: userId }, { deletedById: "", deletedByName: "" });
    },
  };
}
