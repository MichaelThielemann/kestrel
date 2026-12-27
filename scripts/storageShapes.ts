import { compareVersions } from "../packages/contracts/src/helpers/shape-migrations.ts";

/** The lock file, relative to the workspace root. */
export const LOCK_FILE = "fixtures/storage-shapes.json";

/** The command that rewrites the lock. */
export const WRITE_COMMAND = "pnpm storage:check --write";

/** A field as the collection's `ensureCollection` schema declares it. */
export interface RecordedField {
  type: string;
  unique: boolean;
}

/** A column as SQLite reports it after boot. */
export interface RecordedColumn {
  type: string;
  notNull: boolean;
  primaryKey: boolean;
}

/** One collection: its owning package (directory under `packages/`), declared schema, columns and unique indexes (name to columns). */
export interface RecordedCollection {
  package: string;
  schema: Record<string, RecordedField>;
  columns: Record<string, RecordedColumn>;
  unique: Record<string, string[]>;
}

export type Recording = Record<string, RecordedCollection>;

/** Declares added fields of a locked collection, or with `fields` omitted a whole new collection, as needing no storage migration. */
export interface AdditiveEntry {
  collection: string;
  fields?: string[];
  note: string;
}

/** Names the storage migration of the collection's owning package that converts a changed collection to its new shape. */
export interface MigratedEntry {
  collection: string;
  migration: string;
}

export interface StorageLock {
  version: string;
  collections: Recording;
  additive: AdditiveEntry[];
  migrated: MigratedEntry[];
}

/** The id and release of one storage migration of a package's `./storage` export. */
export interface MigrationRef {
  id: string;
  introducedIn: string;
}

export type ChangeKind =
  "added collection" | "removed collection" | "added field" | "removed field" | "changed type" | "changed uniqueness";

export interface ShapeChange {
  collection: string;
  package: string;
  kind: ChangeKind;
  field?: string;
  detail?: string;
}

export interface CheckInput {
  lock: StorageLock;
  recording: Recording;
  workspaceVersion: string;
  /** Storage migrations per package directory. */
  migrations: Readonly<Record<string, readonly MigrationRef[]>>;
}

export interface JustifiedChange extends ShapeChange {
  justifiedBy: string;
}

/** `problems` fail the check; `unjustified` is the subset of them that also makes `--write` refuse. */
export interface CheckResult {
  ok: boolean;
  justified: JustifiedChange[];
  unjustified: string[];
  problems: string[];
}

/** `record` with its keys in sorted order. */
export function sortedKeys<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(
      Object.entries(sortedKeys(Object.fromEntries(Object.entries(value)))).map(([k, v]) => [k, sortDeep(v)]),
    );
  return value;
}

/** The lock as pretty JSON with every object's keys sorted, ending in a newline. */
export function serializeLock(lock: StorageLock): string {
  return `${JSON.stringify(sortDeep(lock), null, 2)}\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function isField(value: unknown): value is RecordedField {
  return isRecord(value) && typeof value.type === "string" && typeof value.unique === "boolean";
}

function isColumn(value: unknown): value is RecordedColumn {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    typeof value.notNull === "boolean" &&
    typeof value.primaryKey === "boolean"
  );
}

function everyValue<T>(value: unknown, guard: (v: unknown) => v is T): value is Record<string, T> {
  return isRecord(value) && Object.values(value).every(guard);
}

function isCollection(value: unknown): value is RecordedCollection {
  return (
    isRecord(value) &&
    typeof value.package === "string" &&
    everyValue(value.schema, isField) &&
    everyValue(value.columns, isColumn) &&
    everyValue(value.unique, isStringArray)
  );
}

function isAdditive(value: unknown): value is AdditiveEntry {
  return (
    isRecord(value) &&
    typeof value.collection === "string" &&
    typeof value.note === "string" &&
    (value.fields === undefined || isStringArray(value.fields))
  );
}

function isMigrated(value: unknown): value is MigratedEntry {
  return isRecord(value) && typeof value.collection === "string" && typeof value.migration === "string";
}

/** Parses the lock file's text; throws when it does not hold a lock. */
export function parseLock(text: string): StorageLock {
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    typeof value.version !== "string" ||
    !everyValue(value.collections, isCollection) ||
    !Array.isArray(value.additive) ||
    !value.additive.every(isAdditive) ||
    !Array.isArray(value.migrated) ||
    !value.migrated.every(isMigrated)
  ) {
    throw new Error(`${LOCK_FILE} is not a storage-shape lock ({ version, collections, additive, migrated })`);
  }
  return { version: value.version, collections: value.collections, additive: value.additive, migrated: value.migrated };
}

function fieldShape(collection: RecordedCollection, field: string): string {
  const declared = collection.schema[field];
  const column = collection.columns[field];
  const parts = [
    declared === undefined ? "undeclared" : declared.type,
    column === undefined
      ? "no column"
      : `${column.type}${column.notNull ? " NOT NULL" : ""}${column.primaryKey ? " PRIMARY KEY" : ""}`,
  ];
  return parts.join(", ");
}

function uniqueOf(collection: RecordedCollection, field: string): boolean {
  return (
    collection.schema[field]?.unique === true ||
    Object.values(collection.unique).some((columns) => columns.length === 1 && columns[0] === field)
  );
}

function fieldsOf(collection: RecordedCollection): Set<string> {
  return new Set([...Object.keys(collection.schema), ...Object.keys(collection.columns)]);
}

function collectionChanges(name: string, before: RecordedCollection, after: RecordedCollection): ShapeChange[] {
  const changes: ShapeChange[] = [];
  const old = fieldsOf(before);
  const now = fieldsOf(after);
  const base = { collection: name, package: after.package };
  for (const field of [...new Set([...old, ...now])].sort()) {
    if (!old.has(field)) changes.push({ ...base, kind: "added field", field });
    else if (!now.has(field)) changes.push({ ...base, kind: "removed field", field });
    else {
      const from = fieldShape(before, field);
      const to = fieldShape(after, field);
      if (from !== to) changes.push({ ...base, kind: "changed type", field, detail: `${from} -> ${to}` });
      if (uniqueOf(before, field) !== uniqueOf(after, field))
        changes.push({
          ...base,
          kind: "changed uniqueness",
          field,
          detail: uniqueOf(after, field) ? "now unique" : "no longer unique",
        });
    }
  }
  const reported = new Set(changes.map((c) => c.field));
  for (const index of [...new Set([...Object.keys(before.unique), ...Object.keys(after.unique)])].sort()) {
    const from = before.unique[index];
    const to = after.unique[index];
    if (JSON.stringify(from) === JSON.stringify(to)) continue;
    if ([...(from ?? []), ...(to ?? [])].every((column) => reported.has(column))) continue;
    changes.push({
      ...base,
      kind: "changed uniqueness",
      detail: `unique index ${index}: ${from === undefined ? "none" : `(${from.join(", ")})`} -> ${to === undefined ? "none" : `(${to.join(", ")})`}`,
    });
  }
  return changes;
}

/** Every storage-shape change from the `locked` collections to the `current` ones, per collection in name order. */
export function diffShapes(locked: Recording, current: Recording): ShapeChange[] {
  const changes: ShapeChange[] = [];
  for (const name of [...new Set([...Object.keys(locked), ...Object.keys(current)])].sort()) {
    const before = locked[name];
    const after = current[name];
    if (before === undefined && after !== undefined)
      changes.push({ collection: name, package: after.package, kind: "added collection" });
    else if (before !== undefined && after === undefined)
      changes.push({ collection: name, package: before.package, kind: "removed collection" });
    else if (before !== undefined && after !== undefined) changes.push(...collectionChanges(name, before, after));
  }
  return changes;
}

function describeChange(change: ShapeChange): string {
  const subject = change.field === undefined ? "" : ` "${change.field}"`;
  const detail = change.detail === undefined ? "" : ` (${change.detail})`;
  return `collection "${change.collection}" (${change.package}): ${change.kind}${subject}${detail}`;
}

function additiveCovers(entry: AdditiveEntry, change: ShapeChange): boolean {
  if (entry.collection !== change.collection) return false;
  if (entry.fields === undefined) return change.kind === "added collection";
  return change.kind === "added field" && change.field !== undefined && entry.fields.includes(change.field);
}

function remedy(change: ShapeChange, version: string): string {
  const migration = `add a storage migration to the ./storage export of ${change.package} whose introducedIn is newer than ${version} and an entry { "collection": "${change.collection}", "migration": "<its id>" } to "migrated" in ${LOCK_FILE}`;
  if (change.kind === "added field")
    return `${migration}, or an entry { "collection": "${change.collection}", "fields": ["${change.field ?? ""}"], "note": "..." } to "additive" in ${LOCK_FILE}`;
  if (change.kind === "added collection")
    return `${migration}, or an entry { "collection": "${change.collection}", "note": "..." } to "additive" in ${LOCK_FILE}`;
  return `${migration}; an "additive" entry in ${LOCK_FILE} covers only added fields and new collections, not this change`;
}

function ownerOf(lock: StorageLock, recording: Recording, collection: string): string | undefined {
  return recording[collection]?.package ?? lock.collections[collection]?.package;
}

function migrationOf(input: CheckInput, entry: MigratedEntry): MigrationRef | undefined {
  const owner = ownerOf(input.lock, input.recording, entry.collection);
  return owner === undefined ? undefined : (input.migrations[owner] ?? []).find((m) => m.id === entry.migration);
}

/**
 * Compares a recording with the lock and justifies each change by a `migrated` entry naming a storage migration of
 * the collection's owning package that is newer than the lock, or by an additive entry.
 */
export function checkStorage(input: CheckInput): CheckResult {
  const { lock, recording, workspaceVersion } = input;
  const changes = diffShapes(lock.collections, recording);
  const justified: JustifiedChange[] = [];
  const unjustified: string[] = [];
  const usable = (entry: MigratedEntry): MigrationRef | undefined => {
    const migration = migrationOf(input, entry);
    return migration !== undefined && compareVersions(migration.introducedIn, lock.version) > 0 ? migration : undefined;
  };
  for (const change of changes) {
    const entry = lock.migrated.find((e) => e.collection === change.collection && usable(e) !== undefined);
    const migration = entry === undefined ? undefined : usable(entry);
    const additive = lock.additive.find((entry) => additiveCovers(entry, change));
    if (migration !== undefined)
      justified.push({
        ...change,
        justifiedBy: `storage migration ${migration.id} (introduced in ${migration.introducedIn})`,
      });
    else if (additive !== undefined) justified.push({ ...change, justifiedBy: `additive entry: ${additive.note}` });
    else
      unjustified.push(
        `${describeChange(change)} has no storage migration and no additive entry: ${remedy(change, lock.version)}`,
      );
  }
  const problems = [...unjustified];
  const covering = (entry: AdditiveEntry): boolean => changes.some((change) => additiveCovers(entry, change));
  for (const entry of lock.additive) {
    const idle =
      entry.fields === undefined
        ? covering(entry)
          ? []
          : [""]
        : entry.fields.length === 0
          ? [""]
          : entry.fields
              .filter((field) => !covering({ ...entry, fields: [field] }))
              .map((field) => ` names field "${field}", which`);
    for (const which of idle)
      problems.push(
        `the additive entry for collection "${entry.collection}"${which} covers no change; remove it from ${LOCK_FILE}`,
      );
  }
  for (const entry of lock.migrated) {
    const migration = migrationOf(input, entry);
    const owner = ownerOf(lock, recording, entry.collection) ?? "no package";
    if (migration === undefined)
      problems.push(
        `the migrated entry for collection "${entry.collection}" names "${entry.migration}", which is not a storage migration of ${owner}; fix or remove it in ${LOCK_FILE}`,
      );
    else if (compareVersions(migration.introducedIn, lock.version) <= 0)
      problems.push(
        `the migrated entry for collection "${entry.collection}" names "${entry.migration}", introduced in ${migration.introducedIn}, not newer than the lock's ${lock.version}; remove it from ${LOCK_FILE}`,
      );
    else if (!changes.some((change) => change.collection === entry.collection))
      problems.push(
        `the migrated entry for collection "${entry.collection}" covers no change; remove it from ${LOCK_FILE}`,
      );
  }
  for (const [name, locked] of Object.entries(lock.collections)) {
    const current = recording[name];
    if (current !== undefined && current.package !== locked.package)
      problems.push(
        `collection "${name}" belongs to ${current.package}, the lock names ${locked.package}; run ${WRITE_COMMAND}`,
      );
  }
  if (compareVersions(workspaceVersion, lock.version) > 0)
    problems.push(
      `the lock was written for ${lock.version}, the workspace is at ${workspaceVersion}; run ${WRITE_COMMAND}`,
    );
  return { ok: problems.length === 0, justified, unjustified, problems };
}

/**
 * The lock `--write` writes: the recording at the workspace version with no additive or migrated entries, or the
 * refusals when a change is unjustified or when the workspace is still at the lock's version. In that case the lock
 * describes a published release and rewriting it would drop the entry that justifies the change.
 */
export function nextLock(input: CheckInput): { lock: StorageLock } | { refused: string[] } {
  const result = checkStorage(input);
  if (result.unjustified.length > 0) return { refused: result.unjustified };
  if (compareVersions(input.workspaceVersion, input.lock.version) === 0) {
    const changes = diffShapes(input.lock.collections, input.recording);
    if (changes.length > 0) {
      return {
        refused: [
          ...changes.map(
            (change) =>
              `${describeChange(change)} changes a collection the lock holds for ${input.lock.version}, the workspace's version`,
          ),
          `keep the justifying migrated or additive entry in ${LOCK_FILE} until the version is bumped; run ${WRITE_COMMAND} only with the bump`,
        ],
      };
    }
  }
  return {
    lock: { version: input.workspaceVersion, collections: sortedKeys(input.recording), additive: [], migrated: [] },
  };
}
