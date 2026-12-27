import { createHash } from "node:crypto";
import type {
  Content,
  ContentDocument,
  ContentModel,
  FieldDefinition,
  FieldType,
} from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import type { Migrations, PendingMigration } from "@michaelthielemann/kestrel-contracts/migrations";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { FoundRef } from "@michaelthielemann/kestrel-contracts/transferContext";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import { mediaTypeMatches } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import {
  acceptProblems,
  carriesAccept,
  isAcceptPattern,
  markProblems,
  schemaRefPositions,
  walkedProjection,
  type SchemaRefAt,
  type ValuePath,
} from "./schema-refs.ts";
import { createPacer, type Building } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { createIndexOwner } from "./owner.ts";
import { createExistence } from "./existence.ts";
import { schemaReader, type SchemaReader, type SchemaSource, type Warn } from "./schemaFiles.ts";
import { createRebuild, INDEX, type IndexBasis, type ReadFindings, type Rebuilt, type Reconciled } from "./rebuild.ts";
import { fieldWalk, type FieldRef } from "./walk.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { depthRefusal, unreadableDepth } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { replaceRows, type Store, type Written } from "@michaelthielemann/kestrel-contracts/helpers/entry-rows";

export { ACCEPT_KEYWORD, REF_KEYWORD, type ValuePath } from "./schema-refs.ts";

/** The code `references.check` answers with when a referenced media file has a type its field does not accept. */
export const MEDIA_TYPE_NOT_ACCEPTED = "MEDIA_TYPE_NOT_ACCEPTED";

/** The status of {@link MEDIA_TYPE_NOT_ACCEPTED}. */
export const MEDIA_TYPE_NOT_ACCEPTED_STATUS = 400;

export { META } from "./owner.ts";
export { readSchemaFile, type SchemaSource, type Warn } from "./schemaFiles.ts";
export { INDEX, INDEX_BUILDING, INDEX_MIGRATION_PENDING, INDEX_TAKEN_OVER } from "./rebuild.ts";
export type { Building } from "@michaelthielemann/kestrel-contracts/helpers/background-work";

/** Part of the extraction hash; changes whenever what the index stores for a document changes. */
export const EXTRACTOR_VERSION = 4;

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

type IndexRow = Pick<
  IndexEntry,
  "fromType" | "fromId" | "field" | "locale" | "toTarget" | "toId" | "via" | "broken" | "checkedAt"
>;

export type ReferencesError = KestrelError<"VALIDATION" | "NOT_FOUND" | "CONFLICT" | "TRANSIENT" | "INTERNAL">;

/** A reference to something that is not there. */
export interface BrokenReference extends Missing {
  /** The target lies in the trash of the library; false when it is gone, and where no `media-view@1` tells. */
  inTrash: boolean;
}

/** The stored document a write replaces, in the language it writes. */
export interface Replaced {
  /** Absent for a single type. */
  id?: string;
  locale?: string;
}

export interface References {
  /** The `ref` fields of `data` that name no existing document or file. With `replaced`, an id that document already holds in the same field and language is not among them. */
  missing(
    type: string,
    data: Record<string, unknown>,
    replaced?: Replaced,
  ): Promise<Result<Missing[], ReferencesError>>;
  /**
   * The media references in `data` whose file `media@1` reports as ready and whose type matches none of the
   * patterns the field accepts: the `accept` config for a `ref` field, `x-kestrel-accept` next to the marker for
   * an id inside a `json` field. An id of a file that is not ready is left to `missing`. Asks `media@1` once,
   * with `files`, and not at all when nothing in `data` has patterns.
   */
  refused(type: string, data: Record<string, unknown>): Promise<Result<Refused[], ReferencesError>>;
  /**
   * Replaces the rows of the document, each marked broken when its target is missing, and takes the mark off the rows
   * that refer to the document. Whether a target in a collection of the consumer's own is missing is left to `scan`.
   */
  index(type: string, id: string): Promise<Result<number, ReferencesError>>;
  /**
   * `data` with each reference at an indexed position replaced by the id `ids` gives for `<target>:<id>`, and the
   * references `data` holds. An id `ids` does not list is kept; each field `defer` names, which must be an
   * optional `ref` field, is `null` in the answer where `data` holds it. Every id in `ids` must be a lower-case UUID,
   * else the answer is `VALIDATION`.
   */
  remap(
    type: string,
    data: Record<string, unknown>,
    ids: Readonly<Record<string, string>>,
    defer?: readonly string[],
  ): Promise<Result<{ data: Record<string, unknown>; found: FoundRef[] }, ReferencesError>>;
  /** Removes the rows of the document and marks those that refer to it as broken. */
  unindex(type: string, id: string): Promise<Result<number, ReferencesError>>;
  /** Marks the references to each of `ids` as broken or not, by whether it exists. Answers how many rows changed. */
  recheck(target: string, ids: readonly string[]): Promise<Result<number, ReferencesError>>;
  /** Which of `ids` exist. A file in the trash exists only where no `media-view@1` says otherwise. */
  existing(target: string, ids: readonly string[]): Promise<Result<Set<string>, ReferencesError>>;
  referrers(target: string, id: string): Promise<Result<Referrer[], ReferencesError>>;
  /** The referrers of each of `ids`, as `referrers` answers them, with one check for all that the index is complete. */
  referrersMany(target: string, ids: readonly string[]): Promise<Result<Map<string, Referrer[]>, ReferencesError>>;
  /** The references of the document that are marked broken, one per target, sorted by field, with whether the target lies in the trash of the library and can be brought back. */
  brokenIn(type: string, id: string): Promise<Result<BrokenReference[], ReferencesError>>;
  scan(): Promise<Result<{ checked: number; broken: number }, ReferencesError>>;
  report(target?: string): Promise<Result<IndexEntry[], ReferencesError>>;
  /**
   * Indexes every document again and then removes the entries whose document is gone. The event loop gets its turn at
   * least every few milliseconds, and saves may go on meanwhile. A call while another rebuild runs starts a new one
   * after it, and every open call is answered with the result of the one asked for last. From the call until that one
   * succeeds, `referrers`, `scan` and `report` answer `TRANSIENT` with `details.reason`
   * {@link INDEX_BUILDING}, since they need the whole index, and the stored index counts as unfinished for the next
   * start. A rebuild that cannot store that changes nothing and fails.
   */
  rebuild(): Promise<Result<Rebuilt, ReferencesError>>;
  /**
   * Rebuilds the index as `rebuild` does when it is unfinished, or when the extraction config or the applied
   * migrations differ from those it was built with. The refusal of reads starts with the call here, too.
   */
  reconcile(): Promise<Result<Reconciled, ReferencesError>>;
  /** How far the running or failed build is, or `null` while the index is complete. */
  building(): Building | null;
  /**
   * The migrations that were not applied when the index was last built or read. Until they are, reads of the index answer
   * `TRANSIENT` with `retryable: false` and `details.reason` {@link INDEX_MIGRATION_PENDING}.
   */
  pending(): readonly PendingMigration[];
  /** Sets what is told of a read that finds the index outdated, which has to start `reconcile`, or a migration pending. */
  watchReads(found: ReadFindings): void;
  /** Ends a rebuild or a scan after the document or entry it is at; an index that is not complete is built anew at the next start. */
  stop(): Promise<void>;
}

const PAGE = 100;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}

/** The sha256 of everything that decides which rows the index holds for a document: targets, `ref` and `json` fields, locales and what the walk reads of each schema. */
export function extractionHash(config: Config, model: ContentModel): string {
  const fields = Object.keys(model.types)
    .sort()
    .flatMap((type) =>
      Object.entries(model.types[type]?.fields ?? {})
        .map(([field, raw]) => ({ type, field, def: contentFieldDefinition(raw) }))
        .filter(
          ({ def }) =>
            def.type === "ref" || def.type === "json" || (config.richtextLinks === true && def.type === "richtext"),
        )
        .map(({ type: owner, field, def }) => ({
          type: owner,
          field,
          kind: def.type,
          to: def.to ?? null,
          localized: def.localized === true,
        })),
    );
  const schemas = Object.fromEntries(
    Object.entries(config.schemas ?? {}).map(([key, source]) => [key, walkedProjection(source.schema)]),
  );
  const input = {
    version: EXTRACTOR_VERSION,
    targets: Object.keys(config.targets).sort(),
    fields,
    locales: model.locales ?? [],
    schemas,
    ...(config.richtextLinks === true ? { richtextLinks: true } : {}),
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(input)))
    .digest("hex");
}

export function createReferencesDefault(
  config: Config,
  content: Content,
  db: Store,
  now: () => number = Date.now,
  media?: MediaFiles,
  warn: Warn = () => {},
  migrations?: Pick<Migrations, "list">,
  mediaView?: MediaView,
): References {
  const model = content.model();
  const locales = model.locales ?? [];
  const fieldsOfType = (type: string, kind: FieldType): Array<[string, FieldDefinition]> =>
    Object.entries(model.types[type]?.fields ?? {})
      .map(([f, raw]) => [f, contentFieldDefinition(raw)] as [string, FieldDefinition])
      .filter(([, def]) => def.type === kind);
  const refFields = (type: string): Array<[string, FieldDefinition]> => fieldsOfType(type, "ref");
  const bodyFields = (type: string): Array<[string, FieldDefinition]> => [
    ...fieldsOfType(type, "json"),
    ...(config.richtextLinks === true ? fieldsOfType(type, "richtext") : []),
  ];

  for (const type of Object.keys(model.types)) {
    for (const [field, def] of refFields(type)) {
      if (def.to === undefined || !(def.to in config.targets))
        throw new Error(
          `references/default: "${type}.${field}" points to "${def.to ?? ""}" which is not a configured target`,
        );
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
  const schemaProblems = (schema: Record<string, unknown>): string[] => [
    ...markProblems(schema),
    ...acceptProblems(schema, mediaTarget),
  ];
  const schemas = new Map<string, SchemaReader>();
  for (const [key, source] of Object.entries(config.schemas ?? {})) {
    if (fieldAt(key)?.type !== "json")
      throw new Error(`references/default: schema "${key}" must name a json field of the content model`);
    const problems = schemaProblems(source.schema);
    if (problems.length > 0) throw new Error(`references/default: schema "${key}": ${problems.join("; ")}`);
    schemas.set(key, schemaReader(key, source, config.watch === true, schemaProblems, warn));
  }
  for (const [name, target] of Object.entries(config.targets)) {
    if ("media" in target && media === undefined)
      throw new Error(`references/default: target "${name}" reads media@1, but no module provides it`);
  }
  const accepted = new Map<string, readonly string[]>();
  for (const [key, patterns] of Object.entries(config.accept ?? {})) {
    const def = fieldAt(key);
    if (def?.type !== "ref")
      throw new Error(`references/default: accept "${key}" must name a ref field of the content model`);
    if (mediaTarget(def.to ?? "") !== true)
      throw new Error(
        `references/default: accept "${key}" needs a ref field to a media target, and "${def.to ?? ""}" is not one`,
      );
    const bad = patterns.filter((pattern) => !isAcceptPattern(pattern));
    if (patterns.length === 0 || bad.length > 0)
      throw new Error(
        `references/default: accept "${key}" must list media type patterns such as "video/*" or "video/mp4"${bad.length > 0 ? `, not ${bad.map((pattern) => JSON.stringify(pattern)).join(", ")}` : ""}`,
      );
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

  const { existing, existingOf } = createExistence({ content, db, media, mediaView, target: knownTarget });

  const targetsOf = (type: string): string[] =>
    Object.entries(config.targets).flatMap(([name, target]) =>
      "content" in target && target.content === type ? [name] : [],
    );

  const mark = async (
    targets: readonly string[],
    ids: readonly string[],
    broken: boolean,
  ): Promise<Result<number, ReferencesError>> => {
    let changed = 0;
    for (let from = 0; targets.length > 0 && from < ids.length; from += PAGE) {
      const due = { toTarget: { in: [...targets] }, toId: { in: ids.slice(from, from + PAGE) }, broken: !broken };
      const any = await db.findOne<IndexEntry>(INDEX, due);
      if (isErr(any)) return any;
      if (any.value === null) continue;
      const marked = await db.updateMany<IndexEntry>(INDEX, due, { broken, checkedAt: now() });
      if (isErr(marked)) return marked;
      changed += marked.value;
    }
    return ok(changed);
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
  const ofTargets = (def: FieldDefinition, refs: FieldRef[]): FieldRef[] =>
    refs.filter((ref) => def.type === "ref" || ref.target in config.targets);
  const walkRefs = (def: FieldDefinition, value: unknown, schema: Record<string, unknown> | undefined): FieldRef[] =>
    ofTargets(def, fieldWalk.refs(def, value, schema));

  const entriesOf = async (
    type: string,
    id: string,
    checkedAt: number,
  ): Promise<Result<Array<Omit<IndexEntry, "id">>, ReferencesError>> => {
    const refs = refFields(type);
    const bodies = bodyFields(type);
    if (refs.length === 0 && bodies.length === 0) return ok([]);
    const out: IndexRow[] = [];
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
        let found: FieldRef[];
        try {
          found = walkRefs(def, doc.value?.[field], schema);
        } catch (thrown) {
          return err(unreadableDepth("references/default", type, doc.value, thrown));
        }
        for (const ref of found)
          out.push({
            fromType: type,
            fromId: id,
            field,
            locale: locale ?? "",
            toTarget: ref.target,
            toId: ref.id,
            via,
            broken: false,
            checkedAt: null,
          });
      }
    }
    const known = out.filter(({ toTarget }) => !("collection" in knownTarget(toTarget)));
    const exists = await existingOf(known);
    if (isErr(exists)) return exists;
    const judged = new Set(known);
    return ok(out.map((row) => (judged.has(row) ? { ...row, broken: !exists.value(row), checkedAt } : row)));
  };

  const extraction = extractionHash(config, model);
  const owner = createIndexOwner(db, extraction);
  const ready = (async () => {
    const prepared = await db.ensureCollection(
      INDEX,
      {
        fromType: "string",
        fromId: "string",
        field: "string",
        locale: "string",
        toTarget: "string",
        toId: "string",
        via: "string",
        broken: "boolean",
        checkedAt: "number",
      },
      {
        indexes: [
          ["fromType", "fromId"],
          ["toTarget", "toId"],
        ],
      },
    );
    if (isErr(prepared))
      throw new Error(`references/default: cannot prepare collection "${INDEX}": ${prepared.error.message}`);
    const state = await owner.prepare();
    if (isErr(state))
      throw new Error(
        `references/default: cannot prepare the collections of the state of the index: ${state.error.message}`,
      );
  })();

  const withVia = (row: IndexEntry): IndexEntry => (row.via === "body" ? row : { ...row, via: "field" });

  const write = async (type: string, id: string): Promise<Result<Written, ReferencesError>> => {
    const checkedAt = now();
    const written = await replaceRows<IndexEntry, ReferencesError>(db, INDEX, {
      type,
      id,
      read: () => entriesOf(type, id, checkedAt),
      owned: () => owner.isOwn(),
    });
    if (isErr(written) || written.value.own) return written;
    const noted = await owner.note(type, id);
    return isErr(noted) ? noted : written;
  };

  const types = Object.keys(model.types).filter((type) => refFields(type).length > 0 || bodyFields(type).length > 0);
  const basisNow = async (): Promise<Result<IndexBasis, ReferencesError>> => {
    const listed = await migrations?.list();
    if (listed === undefined) return ok({ hash: extraction, pending: [] });
    if (isErr(listed))
      return err(
        failure("TRANSIENT", `references/default: the applied migrations could not be read: ${listed.error.message}`, {
          cause: listed.error,
        }),
      );
    const applied = listed.value.applied.map(({ id }) => id).sort();
    return ok({
      hash:
        applied.length === 0
          ? extraction
          : createHash("sha256")
              .update(JSON.stringify([extraction, applied]))
              .digest("hex"),
      pending: listed.value.pending,
    });
  };
  const whole = createRebuild({ db, content, basisNow, types, ready, owner, write });

  const referrersOf = async (target: string, id: string): Promise<Result<Referrer[], ReferencesError>> => {
    const page = await db.findMany<IndexEntry>(
      INDEX,
      { toTarget: target, toId: id },
      { sort: { fromType: "asc", fromId: "asc" } },
    );
    if (isErr(page)) return page;
    const found = referrerRows();
    for (const row of page.value.items.map(withVia)) {
      if (row.fromType === target && row.fromId === id) continue;
      found.add(row.fromType, row.fromId, row.via, row.field, row.locale);
    }
    return ok(found.referrers());
  };

  const referrersMany: References["referrersMany"] = async (target, ids) => {
    knownTarget(target);
    const found = new Map<string, Referrer[]>();
    if (ids.length === 0) return ok(found);
    await ready;
    return whole.reading(async () => {
      for (const id of new Set(ids)) {
        const referrers = await referrersOf(target, id);
        if (isErr(referrers)) return referrers;
        found.set(id, referrers.value);
      }
      return ok(found);
    });
  };

  return {
    async missing(type, data, replaced) {
      knownType(type);
      const named = refFields(type).flatMap(([field, def]) => {
        const id = data[field];
        return typeof id === "string" && id !== "" ? [{ field, toTarget: def.to ?? "", toId: id }] : [];
      });
      const exists = await existingOf(named);
      if (isErr(exists)) return exists;
      const missing = named.filter((ref) => !exists.value(ref));
      const single = model.types[type]?.kind === "single";
      const stored =
        missing.length === 0 || replaced === undefined || (replaced.id === undefined && !single)
          ? ok(null)
          : await content.get(
              type,
              single ? undefined : replaced.id,
              replaced.locale === undefined ? {} : { locale: replaced.locale },
            );
      if (isErr(stored)) return stored;
      return ok(
        missing
          .filter(({ field, toId }) => stored.value?.[field] !== toId)
          .map(({ field, toTarget, toId }) => ({ field, to: toTarget, id: toId })),
      );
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
        if (accept !== undefined && typeof id === "string" && id !== "")
          want({ field, path: [], to: def.to ?? "", id, accept });
      }
      for (const [field] of fieldsOfType(type, "json")) {
        if (!Object.hasOwn(data, field)) continue;
        const schema = await schemaOf(type, field);
        if (schema === undefined || !acceptIn(schema)) continue;
        let positions: SchemaRefAt[];
        try {
          positions = schemaRefPositions(schema, data[field], false);
        } catch (thrown) {
          const tooDeep =
            thrown instanceof RangeError
              ? depthRefusal("references/default", type, { [field]: data[field] })
              : undefined;
          if (tooDeep === undefined) throw thrown;
          return err(tooDeep);
        }
        for (const { target, id, path, accept } of positions)
          if (accept !== undefined && mediaTarget(target) === true) want({ field, path, to: target, id, accept });
      }
      if (wanted.size === 0 || media === undefined) return ok([]);
      const files = await media.files([...new Set([...wanted.values()].map((ref) => ref.id))]);
      if (isErr(files)) return files;
      const typeOf = new Map(files.value.map((file) => [file.id, file.contentType]));
      const out: Refused[] = [];
      for (const ref of wanted.values()) {
        const contentType = typeOf.get(ref.id);
        if (contentType !== undefined && !ref.accept.some((pattern) => mediaTypeMatches(pattern, contentType)))
          out.push({ ...ref, contentType });
      }
      return ok(out);
    },
    async remap(type, data, ids, defer = []) {
      knownType(type);
      const fields = [...refFields(type), ...bodyFields(type)];
      const wrongDefer = defer.filter(
        (field) => !refFields(type).some(([name, def]) => name === field && def.required !== true),
      );
      if (wrongDefer.length > 0)
        return err(
          failure(
            "VALIDATION",
            `references/default: only an optional ref field of ${type} can be written empty, not ${wrongDefer.join(", ")}`,
          ),
        );
      const badIds = Object.entries(ids)
        .filter(([, next]) => !isGeneratedId(next))
        .map(([key]) => key);
      if (badIds.length > 0)
        return err(
          failure(
            "VALIDATION",
            `references/default: a new id must be a lower-case UUID, which the one for ${badIds.slice(0, 5).join(", ")} is not`,
          ),
        );
      const lookup = (target: string, id: string): string | undefined =>
        target in config.targets ? ids[`${target}:${id}`] : undefined;
      const rewritten: Record<string, unknown> = { ...data };
      const found: FoundRef[] = [];
      for (const [field, def] of fields) {
        if (!Object.hasOwn(data, field)) continue;
        const schema = await schemaOf(type, field);
        const via: Via = def.type === "ref" ? "field" : "body";
        const walked = fieldWalk.remap(def, data[field], schema, lookup);
        for (const ref of ofTargets(def, walked.refs))
          found.push({
            target: ref.target,
            id: ref.id,
            field,
            via,
            required: def.type === "ref" && def.required === true,
          });
        rewritten[field] = walked.value;
      }
      for (const field of defer) if (Object.hasOwn(data, field)) rewritten[field] = null;
      return ok({ data: rewritten, found });
    },
    async index(type, id) {
      knownType(type);
      await ready;
      const written = await whole.saving(type, id, () => write(type, id));
      if (isErr(written)) return written;
      const healed = await mark(targetsOf(type), [id], false);
      return isErr(healed) ? healed : ok(written.value.entries);
    },
    async unindex(type, id) {
      knownType(type);
      await ready;
      const removed = await whole.saving(type, id, () => db.deleteMany(INDEX, { fromType: type, fromId: id }));
      if (isErr(removed)) return removed;
      const broken = await mark(targetsOf(type), [id], true);
      return isErr(broken) ? broken : removed;
    },
    async recheck(target, ids) {
      const found = await existing(target, ids);
      if (isErr(found)) return found;
      await ready;
      const wanted = [...new Set(ids)];
      const healed = await mark(
        [target],
        wanted.filter((id) => found.value.has(id)),
        false,
      );
      if (isErr(healed)) return healed;
      const broken = await mark(
        [target],
        wanted.filter((id) => !found.value.has(id)),
        true,
      );
      return isErr(broken) ? broken : ok(healed.value + broken.value);
    },
    existing,
    async referrers(target, id) {
      const found = await referrersMany(target, [id]);
      return isErr(found) ? found : ok(found.value.get(id) ?? []);
    },
    referrersMany,
    async brokenIn(type, id) {
      const rows = await db.findMany<IndexEntry>(INDEX, { fromType: type, fromId: id, broken: true });
      if (isErr(rows)) return rows;
      const found = new Map(rows.value.items.map((row) => [JSON.stringify([row.field, row.toTarget, row.toId]), row]));
      const files = [...found.values()]
        .filter(({ toTarget }) => mediaTarget(toTarget) === true)
        .map(({ toId }) => toId);
      const trashed = files.length === 0 || mediaView === undefined ? ok([]) : await media!.files(files);
      if (isErr(trashed)) return trashed;
      const inTrash = new Set(trashed.value.map((file) => file.id));
      return ok(
        [...found.entries()]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([, { field, toTarget, toId }]) => ({
            field,
            to: toTarget,
            id: toId,
            inTrash: mediaTarget(toTarget) === true && inTrash.has(toId),
          })),
      );
    },

    async scan() {
      await ready;
      const readable = await whole.readable();
      if (isErr(readable)) return readable;
      return whole.alone(async () => {
        const known = new Map<string, boolean>();
        const pace = createPacer();
        let checked = 0;
        let broken = 0;
        const walked = await eachPage<IndexEntry, ReferencesError>(db, INDEX, { pageSize: PAGE }, async (rows) => {
          for (const row of rows) {
            await pace();
            const end = whole.stopped();
            if (end !== null) return err(end);
            const key = `${row.toTarget}/${row.toId}`;
            if (!known.has(key)) {
              const found = await existing(row.toTarget, [row.toId]);
              if (isErr(found)) return found;
              known.set(key, found.value.has(row.toId));
            }
            const exists = known.get(key) === true;
            checked += 1;
            if (!exists) broken += 1;
            if (row.broken === !exists && row.checkedAt !== null) continue;
            const updated = await db.updateOne<IndexEntry>(INDEX, row.id, { broken: !exists, checkedAt: now() });
            if (isErr(updated) && updated.error.code !== "NOT_FOUND") return err(updated.error);
          }
          return ok();
        });
        return isErr(walked) ? walked : ok({ checked, broken });
      });
    },
    async report(target) {
      if (target !== undefined && !Object.hasOwn(config.targets, target))
        return err(failure("VALIDATION", `references/default: unknown target "${target}"`));
      await ready;
      const page = await whole.reading(() =>
        db.findMany<IndexEntry>(INDEX, target === undefined ? { broken: true } : { broken: true, toTarget: target }, {
          sort: { fromType: "asc", fromId: "asc" },
        }),
      );
      return isErr(page) ? page : ok(page.value.items.map(withVia));
    },
    rebuild: whole.rebuild,
    reconcile: whole.reconcile,
    building: whole.building,
    pending: whole.pending,
    watchReads: whole.watchReads,
    stop: whole.stop,
  };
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

export async function referrersLive(
  content: Content,
  target: string,
  id: string,
): Promise<Result<Referrer[], ReferencesError>> {
  const model = content.model();
  const found = referrerRows();
  for (const type of Object.keys(model.types)) {
    for (const [field, raw] of Object.entries(model.types[type]?.fields ?? {})) {
      const def = contentFieldDefinition(raw);
      if (def.type !== "ref" || def.to !== target) continue;
      const fieldLocales = def.localized ? (model.locales ?? []) : [undefined];
      for (const locale of fieldLocales) {
        const page = await content.list(
          type,
          { [field]: id },
          { limit: PAGE, ...(locale === undefined ? {} : { locale }) },
        );
        if (isErr(page)) return page;
        for (const doc of page.value.items) found.add(type, doc.id, "field", field, locale ?? "");
      }
    }
  }
  return ok(found.referrers());
}
