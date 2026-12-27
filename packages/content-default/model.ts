import { z } from "zod";
import type { ContentModel, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { deepEqual, isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type {
  Document,
  FieldType as StorageType,
  Persistence,
  Schema,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { FIELD_STORAGE } from "./check.ts";
import { BASED_ON, CHANGED, stampColumn } from "./state.ts";

/** The collection that records the content model each type was last started with. */
export const MODEL_COLLECTION = "content_model";
/** The row shape this release writes and understands. */
export const MODEL_FORMAT = 1;
/** The persistence schema of {@link MODEL_COLLECTION}: one row per content type. `emptyTexts` says per column how its empty texts are stored: as `null` or, and why, as `""`. */
export const MODEL_SCHEMA: Schema = {
  type: { type: "string", unique: true },
  format: "number",
  fields: "json",
  locales: "json",
  recordedAt: "number",
  emptyTexts: "json",
};

const COMPARISON_CLASS: Readonly<Record<StorageType, "text" | "number">> = {
  string: "text",
  json: "text",
  number: "number",
  boolean: "number",
};

/** What the stored model records about one field: the declared content type and whether it was localized. `removed` marks a field that is stored but no longer declared. */
export interface StoredField {
  type: FieldType;
  localized: boolean;
  removed?: true;
}

/** One row of {@link MODEL_COLLECTION}. */
export interface StoredModelRow extends Document {
  type: string;
  format: number;
  fields: Record<string, StoredField>;
  locales: string[];
  recordedAt: number;
}

/** What a project says about content it gave up: see the `renames`, `dropped` and `droppedLocales` config keys of `content/default`. */
export interface Acknowledgements {
  /** Per type, the new field to the old field it replaces. */
  renames: Record<string, Record<string, string>>;
  /** Per type, the fields whose stored values are given up, or `true` for the whole type. */
  dropped: Record<string, string[] | true>;
  /** Locales whose stored values are given up. */
  droppedLocales: string[];
}

/** A difference between the stored model and the declared one that no acknowledgement covers. */
export interface ModelFinding {
  /** The stable name of the check. */
  check: string;
  message: string;
  /** What to do about it, in which release. */
  hint: string;
}

export const NO_ACKNOWLEDGEMENTS: Acknowledgements = { renames: {}, dropped: {}, droppedLocales: [] };

const UNKNOWN_FORMAT = "start the release that stored it, or a newer one";
const TWO_RELEASES =
  "Retire a field in two releases: the first release declares the field that replaces it and copies the values with a migration, the second release removes the old field";

interface StorageChange {
  type: string;
  field: string;
  stored: FieldType;
  declared: FieldType;
  columns: string[];
}

interface RenameCheck {
  type: string;
  oldField: string;
  newField: string;
  columns: string[];
}

/** What {@link planModel} decided: findings, the rows to record, the columns to retire and the checks that need counts. */
export interface ModelPlan {
  findings: ModelFinding[];
  /** The content of the row of each declared type to record; a type is absent when its row is not understood. */
  desired: Map<string, { fields: Record<string, StoredField>; locales: string[] }>;
  /** The ids of the rows of acknowledged types that leave the collection. */
  remove: string[];
  /** The columns each declared type may have given up, not yet reduced by the columns of its current schema. */
  retired: Map<string, string[]>;
  storageChanges: StorageChange[];
  renameChecks: RenameCheck[];
}

function describedFields(model: ContentModel, type: string): Record<string, StoredField> {
  const out: Record<string, StoredField> = {};
  const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
  for (const [field, raw] of Object.entries(definition?.fields ?? {})) {
    const def = contentFieldDefinition(raw);
    out[field] = { type: def.type, localized: def.localized === true };
  }
  return out;
}

function isStoredField(value: unknown): value is StoredField {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    Object.hasOwn(FIELD_STORAGE, value.type) &&
    typeof value.localized === "boolean"
  );
}

/** The rows of {@link MODEL_COLLECTION} as {@link StoredModelRow}, with an unreadable `fields` or `locales` read as empty. */
export function storedRows(documents: readonly Document[]): StoredModelRow[] {
  return documents.map((doc) => {
    const fields: Record<string, StoredField> = {};
    if (isRecord(doc.fields)) {
      for (const [name, value] of Object.entries(doc.fields)) {
        if (isStoredField(value))
          fields[name] =
            value.removed === true
              ? { type: value.type, localized: value.localized, removed: true }
              : { type: value.type, localized: value.localized };
      }
    }
    const locales = Array.isArray(doc.locales) ? doc.locales.filter((l): l is string => typeof l === "string") : [];
    return {
      id: doc.id,
      type: String(doc.type),
      format: typeof doc.format === "number" ? doc.format : MODEL_FORMAT,
      fields,
      locales,
      recordedAt: typeof doc.recordedAt === "number" ? doc.recordedAt : 0,
    };
  });
}

function acknowledgedFields(ack: Acknowledgements, type: string): Set<string> {
  const dropped = ack.dropped[type];
  return new Set([
    ...(Array.isArray(dropped) ? dropped : []),
    ...Object.values(Object.hasOwn(ack.renames, type) ? (ack.renames[type] ?? {}) : {}),
  ]);
}

function retiredCandidates(
  model: ContentModel,
  ack: Acknowledgements,
  type: string,
  rowLocales: readonly string[],
): string[] {
  const acknowledged = [...acknowledgedFields(ack, type)];
  const locales = [...new Set([...(model.locales ?? []), ...ack.droppedLocales, ...rowLocales])];
  const names = new Set<string>();
  for (const field of acknowledged) {
    names.add(field);
    for (const locale of locales) names.add(localizedColumn(field, locale));
  }
  const declared = Object.keys(Object.hasOwn(model.types, type) ? (model.types[type]?.fields ?? {}) : {});
  for (const locale of ack.droppedLocales) {
    for (const field of [...declared, ...acknowledged]) names.add(localizedColumn(field, locale));
    names.add(stampColumn(CHANGED, locale));
    names.add(stampColumn(BASED_ON, locale));
  }
  if (acknowledged.length > 0) {
    for (const locale of locales) {
      names.add(stampColumn(CHANGED, locale));
      names.add(stampColumn(BASED_ON, locale));
    }
  }
  return [...names];
}

type FindingText = Pick<ModelFinding, "message" | "hint">;

function removed(type: string, field: string): FindingText {
  return {
    message: `content/default: "${type}.${field}" is stored but no longer declared; its values stay in the database and no step reads them`,
    hint: "declare it again; to retire it, copy its values with a migration in this release into the field that replaces it, then remove it and set renames in the next release, or, once its values are no longer needed, list it under dropped",
  };
}

function renamed(type: string, from: string, to: string): FindingText {
  return {
    message: `content/default: "${type}.${from}" is no longer declared and "${type}.${to}" is new, with the same type; if "${to}" replaces "${from}", the stored values of "${from}" are not moved by this`,
    hint: `if "${to}" replaces "${from}", declare "${from}" again and copy its values with a migration in this release, then remove it and set renames: { ${type}: { ${to}: "${from}" } } in the next release; otherwise list "${from}" under dropped once its values are no longer needed`,
  };
}

function columnsOf(model: ContentModel, field: string, localized: boolean): string[] {
  return localized ? (model.locales ?? []).map((locale) => localizedColumn(field, locale)) : [field];
}

/**
 * Compares the stored rows with the model and the acknowledgements. Pure: it reads no collection and writes nothing; the
 * checks that need counts of stored values are described in `storageChanges` and `renameChecks`.
 */
export function planModel(model: ContentModel, rows: readonly StoredModelRow[], ack: Acknowledgements): ModelPlan {
  const plan: ModelPlan = {
    findings: [],
    desired: new Map(),
    remove: [],
    retired: new Map(),
    storageChanges: [],
    renameChecks: [],
  };
  const byType = new Map(rows.map((row) => [row.type, row]));
  const modelLocales = model.locales ?? [];
  const removedLocales = new Map<string, string[]>();

  for (const row of rows) {
    if (Object.hasOwn(model.types, row.type)) continue;
    if (row.format > MODEL_FORMAT)
      plan.findings.push({
        check: "model-format-unknown",
        message: `content/default: the stored model of "${row.type}" has format ${row.format}, which this release does not know; it was not compared`,
        hint: UNKNOWN_FORMAT,
      });
    else if (ack.dropped[row.type] === true) plan.remove.push(row.id);
    else
      plan.findings.push({
        check: "model-type-removed",
        message: `content/default: the content type "${row.type}" is stored but no longer declared; its documents stay in the database and no step reads them`,
        hint: `declare the type again, or, once its documents are no longer needed, set dropped: { ${row.type}: true }`,
      });
  }

  for (const type of Object.keys(model.types)) {
    const declared = describedFields(model, type);
    const row = byType.get(type);
    plan.retired.set(type, retiredCandidates(model, ack, type, row?.locales ?? []));
    if (row === undefined) {
      plan.desired.set(type, { fields: declared, locales: [...modelLocales] });
      continue;
    }
    if (row.format > MODEL_FORMAT) {
      plan.findings.push({
        check: "model-format-unknown",
        message: `content/default: the stored model of "${type}" has format ${row.format}, which this release does not know; it was not compared`,
        hint: UNKNOWN_FORMAT,
      });
      continue;
    }
    const stored = row.fields;
    const next: Record<string, StoredField> = {};
    const acknowledged = acknowledgedFields(ack, type);
    const droppedFields = Array.isArray(ack.dropped[type]) ? ack.dropped[type] : [];

    for (const [field, now] of Object.entries(declared)) {
      const prev = Object.hasOwn(stored, field) ? stored[field] : undefined;
      if (prev === undefined) {
        next[field] = now;
        continue;
      }
      if (prev.localized !== now.localized && !droppedFields.includes(field)) {
        plan.findings.push({
          check: "model-localized-changed",
          message: `content/default: "${type}.${field}" was stored ${prev.localized ? "per locale" : "once"} and is declared ${now.localized ? "per locale" : "once"} now; the values stored the old way are not read`,
          hint: `declare it ${prev.localized ? "per locale" : "once"} again; to change the form, copy its values with a migration in this release into a new field of the wanted form, and once the values stored the old way are no longer needed, list "${field}" under dropped in the next release`,
        });
        next[field] = prev.removed === true ? { type: prev.type, localized: prev.localized } : prev;
        continue;
      }
      next[field] = now;
      if (
        prev.localized === now.localized &&
        FIELD_STORAGE[prev.type] !== FIELD_STORAGE[now.type] &&
        COMPARISON_CLASS[FIELD_STORAGE[prev.type]] === COMPARISON_CLASS[FIELD_STORAGE[now.type]]
      ) {
        plan.storageChanges.push({
          type,
          field,
          stored: prev.type,
          declared: now.type,
          columns: columnsOf(model, field, now.localized),
        });
      }
    }

    const added = Object.keys(declared).filter((field) => !Object.hasOwn(stored, field));
    const claimed = new Set<string>();
    for (const [field, was] of Object.entries(stored)) {
      if (Object.hasOwn(declared, field)) continue;
      if (acknowledged.has(field)) {
        const successor = Object.entries(Object.hasOwn(ack.renames, type) ? (ack.renames[type] ?? {}) : {}).find(
          ([, old]) => old === field,
        )?.[0];
        if (successor === undefined || !Object.hasOwn(declared, successor)) continue;
        const now = declared[successor];
        if (now === undefined) continue;
        if (FIELD_STORAGE[was.type] !== FIELD_STORAGE[now.type] || was.localized !== now.localized) {
          plan.findings.push({
            check: "model-rename-mismatch",
            message: `content/default: renames: { ${type}: { ${successor}: "${field}" } } names "${type}.${successor}" as the successor of "${type}.${field}", but they differ in ${FIELD_STORAGE[was.type] === FIELD_STORAGE[now.type] ? "localized" : "type"} (${was.localized ? "localized " : ""}${was.type} against ${now.localized ? "localized " : ""}${now.type}); the values cannot be carried over as they are`,
            hint: `give "${successor}" the type and localization of "${field}", or, once the values of "${field}" are no longer needed, list it under dropped instead`,
          });
          next[field] = { type: was.type, localized: was.localized, removed: true };
          continue;
        }
        plan.renameChecks.push({
          type,
          oldField: field,
          newField: successor,
          columns: columnsOf(model, successor, now.localized),
        });
        continue;
      }
      next[field] = { type: was.type, localized: was.localized, removed: true };
      const twin = added.find((candidate) => {
        const now = declared[candidate];
        return (
          !claimed.has(candidate) &&
          now !== undefined &&
          FIELD_STORAGE[now.type] === FIELD_STORAGE[was.type] &&
          now.localized === was.localized
        );
      });
      if (twin === undefined) plan.findings.push({ check: "model-field-removed", ...removed(type, field) });
      else {
        claimed.add(twin);
        plan.findings.push({ check: "model-field-renamed", ...renamed(type, field, twin) });
      }
    }

    const missing = row.locales.filter(
      (locale) => !modelLocales.includes(locale) && !ack.droppedLocales.includes(locale),
    );
    for (const locale of missing) removedLocales.set(locale, [...(removedLocales.get(locale) ?? []), type]);
    plan.desired.set(type, { fields: next, locales: [...modelLocales, ...missing] });
  }

  for (const [locale, affected] of removedLocales) {
    plan.findings.push({
      check: "model-locale-removed",
      message: `content/default: the locale "${locale}" is stored for ${affected.map((type) => `"${type}"`).join(", ")} but no longer declared; its translations stay in the database and no step reads them`,
      hint: "declare the locale again, or, once those translations are no longer needed, list it under droppedLocales",
    });
  }
  return plan;
}

function uncopied({ type, oldField, newField }: RenameCheck): FindingText {
  return {
    message: `content/default: renames: { ${type}: { ${newField}: "${oldField}" } } is set, but "${type}" has documents and "${newField}" is empty in all of them, so no value of "${oldField}" was copied`,
    hint: `declare "${oldField}" again and copy its values into "${newField}" with a migration, then set renames in the next release; if "${oldField}" never held values, list it under dropped instead`,
  };
}

/** Whether every field in `plan.renameChecks` was copied; the ones that were not are added to `plan.findings` and keep their old field marked in the row. */
export async function settleRenames(db: Persistence, plan: ModelPlan, rows: readonly StoredModelRow[]): Promise<void> {
  for (const check of plan.renameChecks) {
    const total = await db.count(check.type, {});
    if (isErr(total)) throw new Error(`content/default: cannot count "${check.type}": ${total.error.message}`);
    if (total.value === 0) continue;
    let filled = 0;
    for (const column of check.columns) {
      const counted = await db.count(check.type, { [column]: { ne: null } });
      if (isErr(counted))
        throw new Error(`content/default: cannot count "${check.type}.${column}": ${counted.error.message}`);
      filled += counted.value;
    }
    if (filled > 0) continue;
    plan.findings.push({ check: "model-rename-uncopied", ...uncopied(check) });
    const old = rows.find((row) => row.type === check.type)?.fields[check.oldField];
    const desired = plan.desired.get(check.type);
    if (old !== undefined && desired !== undefined)
      desired.fields[check.oldField] = { type: old.type, localized: old.localized, removed: true };
  }
}

/** Throws when a field changed between storage types that share a column type while values are stored; with no value the change is harmless. */
export async function refuseStoredValues(db: Persistence, plan: ModelPlan): Promise<void> {
  for (const change of plan.storageChanges) {
    let values = 0;
    for (const column of change.columns) {
      const counted = await db.count(change.type, { [column]: { ne: null } });
      if (isErr(counted))
        throw new Error(`content/default: cannot count "${change.type}.${column}": ${counted.error.message}`);
      values += counted.value;
    }
    if (values === 0) continue;
    throw new KestrelBootError(
      "content/default",
      `"${change.type}.${change.field}" was stored as ${change.stored} and is declared as ${change.declared} now, while ${values} value${values === 1 ? " is" : "s are"} stored; the stored values would be misread or overwritten. ${TWO_RELEASES}.`,
      "setup-failed",
    );
  }
}

/** Records the planned rows: creates the missing ones, updates the ones that differ, also one that another process created since `rows` were read, deletes the acknowledged ones; a row that is unchanged is not written. */
export async function writeModel(db: Persistence, plan: ModelPlan, rows: readonly StoredModelRow[]): Promise<void> {
  const fail = (what: string, message: string): never => {
    throw new Error(`content/default: cannot ${what} the stored content model: ${message}`);
  };
  for (const [type, want] of plan.desired) {
    let row = rows.find((candidate) => candidate.type === type);
    if (row === undefined) {
      const created = await db.createOne(MODEL_COLLECTION, {
        type,
        format: MODEL_FORMAT,
        fields: want.fields,
        locales: want.locales,
        recordedAt: Date.now(),
      });
      if (!isErr(created)) continue;
      const other =
        created.error.code === "CONFLICT" ? await db.findOne<StoredModelRow>(MODEL_COLLECTION, { type }) : ok(null);
      if (isErr(other) || other.value === null) return fail("record", created.error.message);
      row = other.value;
    }
    if (!deepEqual(row.fields, want.fields) || !deepEqual(row.locales, want.locales) || row.format !== MODEL_FORMAT) {
      const updated = await db.updateOne(MODEL_COLLECTION, row.id, {
        format: MODEL_FORMAT,
        fields: want.fields,
        locales: want.locales,
        recordedAt: Date.now(),
      });
      if (isErr(updated)) fail("update", updated.error.message);
    }
  }
  for (const id of plan.remove) {
    const deleted = await db.deleteOne(MODEL_COLLECTION, id);
    if (isErr(deleted)) fail("update", deleted.error.message);
  }
}

/** Prepares {@link MODEL_COLLECTION}, reads it and compares it with `model`. */
export async function loadModelPlan(
  db: Persistence,
  model: ContentModel,
  ack: Partial<Acknowledgements> | undefined,
): Promise<{ plan: ModelPlan; rows: StoredModelRow[] }> {
  const prepared = await db.ensureCollection(MODEL_COLLECTION, MODEL_SCHEMA);
  if (isErr(prepared))
    throw new Error(`content/default: cannot prepare the stored content model: ${prepared.error.message}`);
  const recorded = await db.findMany(MODEL_COLLECTION, {});
  if (isErr(recorded))
    throw new Error(`content/default: cannot read the stored content model: ${recorded.error.message}`);
  const rows = storedRows(recorded.value.items);
  return { plan: planModel(model, rows, { ...NO_ACKNOWLEDGEMENTS, ...ack }), rows };
}

/** The config keys that acknowledge what the project gave up; see {@link Acknowledgements}. */
export const acknowledgementShape = {
  renames: z
    .record(z.string(), z.record(z.string(), z.string().min(1)))
    .default({})
    .describe(
      "Per type, the new field to the old field it replaces, as the last step of retiring a field over two releases: the old field is removed from the model and its stored values were copied to the new field before. The boot checks that the types match and that the values were copied",
    ),
  dropped: z
    .record(z.string(), z.union([z.array(z.string().min(1)), z.literal(true)]))
    .default({})
    .describe(
      "Per type, the fields whose stored values are given up on purpose, or true for a type that is no longer declared. A field that is still declared gives up only its previous stored form, for a changed localized flag",
    ),
  droppedLocales: z
    .array(z.string().regex(/^[A-Za-z0-9_-]+$/, 'a locale code may only contain letters, digits, "_" and "-"'))
    .default([])
    .describe("Locales whose stored translations are given up on purpose"),
};

/** The `renames`, `dropped` and `droppedLocales` of `config` against the content model: undeclared types and fields, a replaced field that is still declared, an old field used twice, and a locale or type that is still declared. */
export function acknowledgementProblems(
  model: ContentModel,
  ack: Acknowledgements,
): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  const declared = (type: string) => (Object.hasOwn(model.types, type) ? model.types[type] : undefined);
  const used = new Map<string, string[]>();
  for (const [type, entries] of Object.entries(ack.renames)) {
    const definition = declared(type);
    if (definition === undefined) {
      problems.push({ path: ["renames", type], message: `the content model has no type "${type}"` });
      continue;
    }
    const seen = new Set<string>();
    for (const [next, old] of Object.entries(entries)) {
      if (!Object.hasOwn(definition.fields, next))
        problems.push({
          path: ["renames", type, next],
          message: `"${type}" has no field "${next}" to take the values of "${old}"`,
        });
      if (Object.hasOwn(definition.fields, old))
        problems.push({
          path: ["renames", type, next],
          message: `"${type}.${old}" is still declared; a field is renamed only after the old one is removed`,
        });
      if (seen.has(old))
        problems.push({ path: ["renames", type, next], message: `"${old}" is named as the old field of two fields` });
      seen.add(old);
    }
    used.set(type, [...seen]);
  }
  for (const [type, entry] of Object.entries(ack.dropped)) {
    if (entry === true) {
      if (declared(type) !== undefined)
        problems.push({
          path: ["dropped", type],
          message: `"${type}" is still declared; only a type that is no longer declared is given up as a whole`,
        });
    } else {
      for (const field of entry)
        if (used.get(type)?.includes(field))
          problems.push({
            path: ["dropped", type],
            message: `"${type}.${field}" is acknowledged by renames and by dropped`,
          });
    }
  }
  ack.droppedLocales.forEach((locale, at) => {
    if ((model.locales ?? []).includes(locale))
      problems.push({ path: ["droppedLocales", at], message: `the locale "${locale}" is still declared` });
  });
  return problems;
}
