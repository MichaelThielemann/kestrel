import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { Content, ContentDocument, ContentModel, FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { FoundRef } from "@michaelthielemann/kestrel-contracts/transferContext";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import { mediaTypeMatches } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { acceptProblems, carriesAccept, isAcceptPattern, schemaRefPositions, walkedProjection, type ValuePath } from "./schema-refs.ts";
import { fieldWalk, type FieldRef } from "./walk.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";

export { ACCEPT_KEYWORD, REF_KEYWORD, type ValuePath } from "./schema-refs.ts";

/** The code `references.check` answers with when a referenced media file has a type its field does not accept. */
export const MEDIA_TYPE_NOT_ACCEPTED = "MEDIA_TYPE_NOT_ACCEPTED";

/** The status of {@link MEDIA_TYPE_NOT_ACCEPTED}. */
export const MEDIA_TYPE_NOT_ACCEPTED_STATUS = 400;

export const INDEX = "references_index";
export const META = "references_meta";

/** Part of the extraction hash; changes whenever what the index extracts from a document changes. */
export const EXTRACTOR_VERSION = 2;

/** Where a reference was found: a `ref` field of the content model, or inside a `json` field (an internal link, or an id at a position its schema marks). */
export type Via = "field" | "body";

/** A type of `content@1`, the ready files of the `media@1` provider, or a collection of the consumer's own; never another module's collection. */
export type Target = { content: string } | { media: true } | { collection: string };

export interface Config {
  targets: Record<string, Target>;
  /** JSON Schemas of `json` fields, keyed `"<type>.<field>"`. Strings at positions marked `"x-kestrel-ref": "<target>"` are indexed as ids of that target. */
  schemas?: Record<string, SchemaSource>;
  /** Re-read a schema file whose modification time changed, before each index of its field. */
  watch?: boolean;
  /** Also index and rewrite `kestrel:<type>:<id>` links in `richtext` fields, as references found `"body"`. */
  richtextLinks?: boolean;
  /**
   * The media type patterns a `ref` field to a media target accepts, keyed `"<type>.<field>"`, matched as
   * `mediaTypeMatches` does (`"video/*"`, `"video/mp4"`). The counterpart of `x-kestrel-accept` in a schema.
   */
  accept?: Record<string, readonly string[]>;
}

/** A schema of a `json` field, and the file it was read from when it came from one. */
export interface SchemaSource {
  schema: Record<string, unknown>;
  file?: { path: string; mtimeMs: number };
}

export interface Missing {
  field: string;
  to: string;
  id: string;
}

/** A reference to a ready media file whose type matches none of the patterns its field accepts. */
export interface Refused {
  field: string;
  /** Where the id sits inside a `json` field's value; empty for a `ref` field. */
  path: ValuePath;
  to: string;
  id: string;
  /** The file's stored type. */
  contentType: string;
  accept: readonly string[];
}

export interface Referrer {
  type: string;
  /** The fields of the document that hold a reference found this way, sorted and unique. */
  fields: string[];
  id: string;
  via: Via;
  /** The locales under which the document references the target, sorted and unique. Empty when any of its references sits in a field that is not localized, because the use then holds in every language. */
  locales: string[];
}

export interface IndexEntry extends Document {
  fromType: string;
  fromId: string;
  field: string;
  locale: string;
  toTarget: string;
  toId: string;
  via: Via;
  broken: boolean;
  checkedAt: number | null;
}

export type ReferencesError = KestrelError<"VALIDATION" | "NOT_FOUND" | "CONFLICT" | "TRANSIENT">;

export interface References {
  missing(type: string, data: Record<string, unknown>): Promise<Result<Missing[], ReferencesError>>;
  /**
   * The media references in `data` whose file `media@1` reports as ready and whose type matches none of the
   * patterns the field accepts: the `accept` config for a `ref` field, `x-kestrel-accept` next to the marker for
   * an id inside a `json` field. An id of a file that is not ready is left to `missing`. Asks `media@1` once,
   * with `files`, and not at all when nothing in `data` has patterns.
   */
  refused(type: string, data: Record<string, unknown>): Promise<Result<Refused[], ReferencesError>>;
  index(type: string, id: string): Promise<Result<number, ReferencesError>>;
  /**
   * `data` with each reference at an indexed position replaced by the id `ids` gives for `<target>:<id>`, and the
   * references `data` holds. An id `ids` does not list is kept; each field `defer` names, which must be an
   * optional `ref` field, is `null` in the answer where `data` holds it. Every id in `ids` must be a lower-case UUID,
   * else the answer is `VALIDATION`.
   */
  remap(type: string, data: Record<string, unknown>, ids: Readonly<Record<string, string>>, defer?: readonly string[]): Promise<Result<{ data: Record<string, unknown>; found: FoundRef[] }, ReferencesError>>;
  unindex(type: string, id: string): Promise<Result<number, ReferencesError>>;
  referrers(target: string, id: string): Promise<Result<Referrer[], ReferencesError>>;
  scan(): Promise<Result<{ checked: number; broken: number }, ReferencesError>>;
  report(target?: string): Promise<Result<IndexEntry[], ReferencesError>>;
  rebuild(): Promise<Result<{ documents: number; entries: number }, ReferencesError>>;
  /** Rebuilds the index when the extraction config differs from the one it was built with, and records the new one. */
  reconcile(): Promise<Result<{ rebuilt: false } | { rebuilt: true; documents: number; entries: number }, ReferencesError>>;
}

const PAGE = 100;

type SchemaReader = () => Promise<Record<string, unknown>>;

/** Where `createReferencesDefault` reports a problem it keeps working through, such as a watched schema file it refuses. */
export type Warn = (message: string, data?: Record<string, unknown>) => void;

/** Reads a JSON Schema file, throwing with the field and path when it is missing or not a JSON object. */
export async function readSchemaFile(key: string, path: string): Promise<SchemaSource> {
  let parsed: unknown;
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (cause) {
    throw new Error(`references/default: cannot read schema for "${key}" at ${path}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
  if (!isRecord(parsed)) throw new Error(`references/default: cannot read schema for "${key}" at ${path}: not a JSON object`);
  return { schema: parsed, file: { path, mtimeMs } };
}

function schemaReader(key: string, source: SchemaSource, watch: boolean, problems: (schema: Record<string, unknown>) => string[], warn: Warn): SchemaReader {
  let cached = { schema: structuredClone(source.schema), mtimeMs: source.file?.mtimeMs };
  let refusedMtimeMs: number | undefined;
  const file = source.file;
  if (!watch || file === undefined) return async () => cached.schema;
  return async () => {
    try {
      const { mtimeMs } = await stat(file.path);
      if (cached.mtimeMs === mtimeMs || refusedMtimeMs === mtimeMs) return cached.schema;
      const next = (await readSchemaFile(key, file.path)).schema;
      const found = problems(next);
      if (found.length === 0) {
        cached = { schema: next, mtimeMs };
      } else {
        refusedMtimeMs = mtimeMs;
        warn(`references/default: schema "${key}" keeps its last good version: ${found.join("; ")}`, { schema: key, path: file.path });
      }
    } catch {
      return cached.schema;
    }
    return cached.schema;
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

/** The sha256 of everything that decides which rows the index holds for a document: targets, `ref` and `json` fields, locales and what the walk reads of each schema. */
export function extractionHash(config: Config, model: ContentModel): string {
  const fields = Object.keys(model.types)
    .sort()
    .flatMap((type) =>
      Object.entries(model.types[type]?.fields ?? {})
        .map(([field, raw]) => ({ type, field, def: contentFieldDefinition(raw) }))
        .filter(({ def }) => def.type === "ref" || def.type === "json" || (config.richtextLinks === true && def.type === "richtext"))
        .map(({ type: owner, field, def }) => ({ type: owner, field, kind: def.type, to: def.to ?? null, localized: def.localized === true })),
    );
  const schemas = Object.fromEntries(Object.entries(config.schemas ?? {}).map(([key, source]) => [key, walkedProjection(source.schema)]));
  const input = { version: EXTRACTOR_VERSION, targets: Object.keys(config.targets).sort(), fields, locales: model.locales ?? [], schemas, ...(config.richtextLinks === true ? { richtextLinks: true } : {}) };
  return createHash("sha256").update(JSON.stringify(canonical(input))).digest("hex");
}

export function createReferencesDefault(config: Config, content: Content, db: Persistence, now: () => number = Date.now, media?: MediaFiles, warn: Warn = () => {}): References {
  const model = content.model();
  const locales = model.locales ?? [];
  const fieldsOfType = (type: string, kind: FieldType): Array<[string, FieldDefinition]> =>
    Object.entries(model.types[type]?.fields ?? {})
      .map(([f, raw]) => [f, contentFieldDefinition(raw)] as [string, FieldDefinition])
      .filter(([, def]) => def.type === kind);
  const refFields = (type: string): Array<[string, FieldDefinition]> => fieldsOfType(type, "ref");
  const bodyFields = (type: string): Array<[string, FieldDefinition]> => [...fieldsOfType(type, "json"), ...(config.richtextLinks === true ? fieldsOfType(type, "richtext") : [])];

  for (const type of Object.keys(model.types)) {
    for (const [field, def] of refFields(type)) {
      if (def.to === undefined || !(def.to in config.targets)) throw new Error(`references/default: "${type}.${field}" points to "${def.to ?? ""}" which is not a configured target`);
    }
  }
  const fieldAt = (key: string): FieldDefinition | undefined => {
    const at = key.indexOf(".");
    const raw = at < 0 ? undefined : model.types[key.slice(0, at)]?.fields[key.slice(at + 1)];
    return raw === undefined ? undefined : contentFieldDefinition(raw);
  };
  const mediaTarget = (name: string): boolean | undefined => {
    const target = Object.hasOwn(config.targets, name) ? config.targets[name] : undefined;
    return target === undefined ? undefined : "media" in target;
  };
  const schemaProblems = (schema: Record<string, unknown>): string[] => acceptProblems(schema, mediaTarget);
  const schemas = new Map<string, SchemaReader>();
  for (const [key, source] of Object.entries(config.schemas ?? {})) {
    if (fieldAt(key)?.type !== "json") throw new Error(`references/default: schema "${key}" must name a json field of the content model`);
    const problems = schemaProblems(source.schema);
    if (problems.length > 0) throw new Error(`references/default: schema "${key}": ${problems.join("; ")}`);
    schemas.set(key, schemaReader(key, source, config.watch === true, schemaProblems, warn));
  }
  for (const [name, target] of Object.entries(config.targets)) {
    if ("media" in target && media === undefined) throw new Error(`references/default: target "${name}" reads media@1, but no module provides it`);
  }
  const accepted = new Map<string, readonly string[]>();
  for (const [key, patterns] of Object.entries(config.accept ?? {})) {
    const def = fieldAt(key);
    if (def?.type !== "ref") throw new Error(`references/default: accept "${key}" must name a ref field of the content model`);
    if (mediaTarget(def.to ?? "") !== true) throw new Error(`references/default: accept "${key}" needs a ref field to a media target, and "${def.to ?? ""}" is not one`);
    const bad = patterns.filter((pattern) => !isAcceptPattern(pattern));
    if (patterns.length === 0 || bad.length > 0) throw new Error(`references/default: accept "${key}" must list media type patterns such as "video/*" or "video/mp4"${bad.length > 0 ? `, not ${bad.map((pattern) => JSON.stringify(pattern)).join(", ")}` : ""}`);
    accepted.set(key, [...patterns]);
  }
  const knownType = (type: string): void => {
    if (!(type in model.types)) throw new Error(`references/default: unknown type "${type}"`);
  };
  const knownTarget = (target: string): Target => {
    const t = config.targets[target];
    if (!t) throw new Error(`references/default: unknown target "${target}"`);
    return t;
  };

  const exists = async (target: Target, id: string): Promise<Result<boolean, ReferencesError>> => {
    if ("content" in target) {
      const doc = await content.get(target.content, id);
      if (isErr(doc)) return doc;
      return ok(doc.value !== null);
    }
    if ("media" in target) {
      const file = await media!.file(id);
      if (isErr(file)) return file;
      return ok(file.value !== null);
    }
    const row = await db.findOne(target.collection, { id });
    if (isErr(row)) return row;
    return ok(row.value !== null);
  };

  const acceptCarriers = new WeakMap<Record<string, unknown>, boolean>();
  const acceptIn = (schema: Record<string, unknown>): boolean => {
    let carries = acceptCarriers.get(schema);
    if (carries === undefined) {
      carries = carriesAccept(schema);
      acceptCarriers.set(schema, carries);
    }
    return carries;
  };
  const schemaOf = async (type: string, field: string): Promise<Record<string, unknown> | undefined> => {
    const reader = schemas.get(`${type}.${field}`);
    return reader === undefined ? undefined : reader();
  };
  const walkRefs = (def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined): FieldRef[] => fieldWalk.refs(def, value, schema).filter((ref) => def.type === "ref" || ref.target in config.targets);

  const entriesOf = async (type: string, id: string): Promise<Result<Array<Omit<IndexEntry, "id">>, ReferencesError>> => {
    const refs = refFields(type);
    const bodies = bodyFields(type);
    if (refs.length === 0 && bodies.length === 0) return ok([]);
    const out: Array<Omit<IndexEntry, "id">> = [];
    const docs = new Map<string, ContentDocument | null>();
    const docFor = async (locale: string | undefined): Promise<Result<ContentDocument | null, ReferencesError>> => {
      const key = locale ?? "";
      if (docs.has(key)) return ok(docs.get(key) ?? null);
      const doc = await content.get(type, id, locale === undefined ? {} : { locale });
      if (isErr(doc)) return doc;
      docs.set(key, doc.value);
      return ok(doc.value);
    };
    const localesOf = (def: FieldDefinition): Array<string | undefined> => (def.localized ? locales : [undefined]);
    for (const [field, def] of [...refs, ...bodies]) {
      const schema = await schemaOf(type, field);
      for (const locale of localesOf(def)) {
        const doc = await docFor(locale);
        if (isErr(doc)) return doc;
        const via: Via = def.type === "ref" ? "field" : "body";
        for (const ref of walkRefs(def, doc.value?.[field], schema)) out.push({ fromType: type, fromId: id, field, locale: locale ?? "", toTarget: ref.target, toId: ref.id, via, broken: false, checkedAt: null });
      }
    }
    return ok(out);
  };

  const ready = (async () => {
    const prepared = await db.ensureCollection(INDEX, { fromType: "string", fromId: "string", field: "string", locale: "string", toTarget: "string", toId: "string", via: "string", broken: "boolean", checkedAt: "number" }, { indexes: [["fromType", "fromId"], ["toTarget", "toId"]] });
    if (isErr(prepared)) throw new Error(`references/default: cannot prepare collection "${INDEX}": ${prepared.error.message}`);
  })();

  const withVia = (row: IndexEntry): IndexEntry => (row.via === "body" ? row : { ...row, via: "field" });

  const index: References["index"] = async (type, id) => {
    knownType(type);
    await ready;
    const entries = await entriesOf(type, id);
    if (isErr(entries)) return entries;
    const deleted = await db.deleteMany(INDEX, { fromType: type, fromId: id });
    if (isErr(deleted)) return deleted;
    if (entries.value.length > 0) {
      const created = await db.createMany<IndexEntry>(INDEX, entries.value);
      if (isErr(created)) return created;
    }
    return ok(entries.value.length);
  };

  const indexedType = (type: string): boolean => Object.hasOwn(model.types, type) && (refFields(type).length > 0 || bodyFields(type).length > 0);

  const dropOrphans = async (): Promise<Result<void, ReferencesError>> => {
    const checked = new Set<string>();
    return eachPage<IndexEntry, ReferencesError>(db, INDEX, { pageSize: PAGE }, async (rows) => {
      for (const row of rows) {
        const key = `${row.fromType}\u0000${row.fromId}`;
        if (checked.has(key)) continue;
        checked.add(key);
        if (indexedType(row.fromType)) {
          const doc = await content.get(row.fromType, row.fromId);
          if (isErr(doc)) return doc;
          if (doc.value !== null && doc.value.id === row.fromId) continue;
        }
        const deleted = await db.deleteMany(INDEX, { fromType: row.fromType, fromId: row.fromId });
        if (isErr(deleted)) return deleted;
      }
      return ok();
    });
  };

  const hash = extractionHash(config, model);
  const api: References = {
    async missing(type, data) {
      knownType(type);
      const out: Missing[] = [];
      for (const [field, def] of refFields(type)) {
        const id = data[field];
        if (typeof id !== "string" || id === "") continue;
        const to = def.to ?? "";
        const found = await exists(knownTarget(to), id);
        if (isErr(found)) return found;
        if (!found.value) out.push({ field, to, id });
      }
      return ok(out);
    },
    async refused(type, data) {
      knownType(type);
      const wanted = new Map<string, Omit<Refused, "contentType">>();
      const want = (ref: Omit<Refused, "contentType">): void => {
        const key = JSON.stringify([ref.field, ref.path, ref.id, ref.accept]);
        if (!wanted.has(key)) wanted.set(key, ref);
      };
      for (const [field, def] of refFields(type)) {
        const accept = accepted.get(`${type}.${field}`);
        const id = data[field];
        if (accept !== undefined && typeof id === "string" && id !== "") want({ field, path: [], to: def.to ?? "", id, accept });
      }
      for (const [field] of fieldsOfType(type, "json")) {
        if (!Object.hasOwn(data, field)) continue;
        const schema = await schemaOf(type, field);
        if (schema === undefined || !acceptIn(schema)) continue;
        for (const { target, id, path, accept } of schemaRefPositions(schema, data[field])) if (accept !== undefined && mediaTarget(target) === true) want({ field, path, to: target, id, accept });
      }
      if (wanted.size === 0 || media === undefined) return ok([]);
      const files = await media.files([...new Set([...wanted.values()].map((ref) => ref.id))]);
      if (isErr(files)) return files;
      const typeOf = new Map(files.value.map((file) => [file.id, file.contentType]));
      const out: Refused[] = [];
      for (const ref of wanted.values()) {
        const contentType = typeOf.get(ref.id);
        if (contentType !== undefined && !ref.accept.some((pattern) => mediaTypeMatches(pattern, contentType))) out.push({ ...ref, contentType });
      }
      return ok(out);
    },
    async remap(type, data, ids, defer = []) {
      knownType(type);
      const fields = [...refFields(type), ...bodyFields(type)];
      const wrongDefer = defer.filter((field) => !refFields(type).some(([name, def]) => name === field && def.required !== true));
      if (wrongDefer.length > 0) return err(failure("VALIDATION", `references/default: only an optional ref field of ${type} can be written empty, not ${wrongDefer.join(", ")}`));
      const badIds = Object.entries(ids).filter(([, next]) => !isGeneratedId(next)).map(([key]) => key);
      if (badIds.length > 0) return err(failure("VALIDATION", `references/default: a new id must be a lower-case UUID, which the one for ${badIds.slice(0, 5).join(", ")} is not`));
      const lookup = (target: string, id: string): string | undefined => (target in config.targets ? ids[`${target}:${id}`] : undefined);
      const rewritten: Record<string, unknown> = { ...data };
      const found: FoundRef[] = [];
      for (const [field, def] of fields) {
        if (!Object.hasOwn(data, field)) continue;
        const schema = await schemaOf(type, field);
        const via: Via = def.type === "ref" ? "field" : "body";
        for (const ref of walkRefs(def, data[field], schema)) found.push({ target: ref.target, id: ref.id, field, via, required: def.type === "ref" && def.required === true });
        rewritten[field] = fieldWalk.rewrite(def, data[field], schema, lookup);
      }
      for (const field of defer) if (Object.hasOwn(data, field)) rewritten[field] = null;
      return ok({ data: rewritten, found });
    },
    index,
    async unindex(type, id) {
      knownType(type);
      await ready;
      return db.deleteMany(INDEX, { fromType: type, fromId: id });
    },
    async referrers(target, id) {
      knownTarget(target);
      await ready;
      const page = await db.findMany<IndexEntry>(INDEX, { toTarget: target, toId: id }, { sort: { fromType: "asc", fromId: "asc" } });
      if (isErr(page)) return page;
      const rows = page.value.items.map(withVia);
      const found = referrerRows();
      for (const row of rows) {
        if (row.fromType === target && row.fromId === id) continue;
        found.add(row.fromType, row.fromId, row.via, row.field, row.locale);
      }
      return ok(found.referrers());
    },
    async scan() {
      await ready;
      const cache = new Map<string, boolean>();
      let checked = 0;
      let broken = 0;
      for (let offset = 0; ; offset += PAGE) {
        const page = await db.findMany<IndexEntry>(INDEX, {}, { sort: { id: "asc" }, limit: PAGE, offset });
        if (isErr(page)) return page;
        for (const row of page.value.items) {
          const key = `${row.toTarget}/${row.toId}`;
          let known = cache.get(key);
          if (known === undefined) {
            const found = await exists(knownTarget(row.toTarget), row.toId);
            if (isErr(found)) return found;
            known = found.value;
            cache.set(key, known);
          }
          checked += 1;
          if (!known) broken += 1;
          if (row.broken !== !known || row.checkedAt === null) {
            const updated = await db.updateOne<IndexEntry>(INDEX, row.id, { broken: !known, checkedAt: now() });
            if (isErr(updated)) return updated;
          }
        }
        if (page.value.items.length < PAGE) break;
      }
      return ok({ checked, broken });
    },
    async report(target) {
      await ready;
      if (target !== undefined && !Object.hasOwn(config.targets, target)) return err(failure("VALIDATION", `references/default: unknown target "${target}"`));
      const page = await db.findMany<IndexEntry>(INDEX, target === undefined ? { broken: true } : { broken: true, toTarget: target }, { sort: { fromType: "asc", fromId: "asc" } });
      if (isErr(page)) return page;
      return ok(page.value.items.map(withVia));
    },
    async rebuild() {
      await ready;
      let documents = 0;
      let entries = 0;
      for (const type of Object.keys(model.types)) {
        if (refFields(type).length === 0 && bodyFields(type).length === 0) continue;
        for (let offset = 0; ; offset += PAGE) {
          const page = await content.list(type, {}, { limit: PAGE, offset });
          if (isErr(page)) return page;
          for (const doc of page.value.items) {
            documents += 1;
            const count = await index(type, doc.id);
            if (isErr(count)) return count;
            entries += count.value;
          }
          if (page.value.items.length < PAGE) break;
        }
      }
      const dropped = await dropOrphans();
      if (isErr(dropped)) return dropped;
      return ok({ documents, entries });
    },
    async reconcile() {
      await ready;
      const prepared = await db.ensureCollection(META, { hash: "string" });
      if (isErr(prepared)) return prepared;
      const row = await db.findOne<Document & { hash: string }>(META, { id: "extraction" });
      if (isErr(row)) return row;
      if (row.value?.hash === hash) return ok({ rebuilt: false });
      const rebuilt = await api.rebuild();
      if (isErr(rebuilt)) return rebuilt;
      const written = row.value === null ? await db.createOne(META, { id: "extraction", hash }) : await db.updateOne(META, "extraction", { hash });
      if (isErr(written)) return written;
      return ok({ rebuilt: true, ...rebuilt.value });
    },
  };
  return api;
}

function localesOf(found: ReadonlySet<string>): string[] {
  return found.has("") ? [] : [...found].sort();
}

function referrerRows() {
  const out: Referrer[] = [];
  const seen = new Map<Referrer, { fields: Set<string>; locales: Set<string> }>();
  return {
    add(type: string, id: string, via: Via, field: string, locale: string): void {
      let entry = out.find((r) => r.type === type && r.id === id && r.via === via);
      if (entry === undefined) {
        entry = { type, fields: [], id, via, locales: [] };
        out.push(entry);
        seen.set(entry, { fields: new Set(), locales: new Set() });
      }
      seen.get(entry)?.fields.add(field);
      seen.get(entry)?.locales.add(locale);
    },
    referrers(): Referrer[] {
      for (const [entry, { fields, locales }] of seen) {
        entry.fields = [...fields].sort();
        entry.locales = localesOf(locales);
      }
      return out;
    },
  };
}

export async function referrersLive(content: Content, target: string, id: string): Promise<Result<Referrer[], ReferencesError>> {
  const model = content.model();
  const found = referrerRows();
  for (const type of Object.keys(model.types)) {
    for (const [field, raw] of Object.entries(model.types[type]?.fields ?? {})) {
      const def = contentFieldDefinition(raw);
      if (def.type !== "ref" || def.to !== target) continue;
      const fieldLocales = def.localized ? (model.locales ?? []) : [undefined];
      for (const locale of fieldLocales) {
        const page = await content.list(type, { [field]: id }, { limit: PAGE, ...(locale === undefined ? {} : { locale }) });
        if (isErr(page)) return page;
        for (const doc of page.value.items) found.add(type, doc.id, "field", field, locale ?? "");
      }
    }
  }
  return ok(found.referrers());
}
