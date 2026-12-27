import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  boot,
  loadConfig,
  loadModules,
  loadPipelines,
  silentLogger,
  type ModuleDefinition,
} from "../packages/core/src/index.ts";
import type { KestrelConfigInput } from "../packages/core/src/defineConfig.ts";
import type { FieldDefinition, Persistence, Schema } from "../packages/contracts/src/persistence2.ts";
import persistenceSqlite from "../packages/persistence-sqlite/module.ts";
import eventsInmemory from "../packages/events-inmemory/module.ts";
import eventsQueue from "../packages/events-queue/module.ts";
import authnMulti from "../packages/authn-multi/module.ts";
import mfaTotp from "../packages/mfa-totp/module.ts";
import contentDefault from "../packages/content-default/module.ts";
import workflowDefault from "../packages/workflow-default/module.ts";
import blobstoreFilesystem from "../packages/blobstore-filesystem/module.ts";
import bulkDefault from "../packages/bulk-default/module.ts";
import transferDefault from "../packages/transfer-default/module.ts";
import { CONTENT_FIXTURE_COLLECTION, CONTENT_FIXTURE_LOCALES, CONTENT_FIXTURE_TYPES } from "./storageContentModel.ts";
import {
  sortedKeys,
  type Recording,
  type RecordedCollection,
  type RecordedColumn,
  type RecordedField,
} from "./storageShapes.ts";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packagesDir = join(workspace, "packages") + sep;
const example = join(workspace, "examples", "minimal");

const PASS_THROUGH = [
  `persistence-sqlite${sep}`,
  ...["owned", "masked"].map((view) => join("contracts", "src", "helpers", `persistence.${view}.ts`)),
];

function frameFile(line: string): string | null {
  const match = /(file:\/\/[^\s)]+|\/[^\s)]+?)(?::\d+){1,2}\)?\s*$/.exec(line.trim());
  if (match === null) return null;
  const raw = match[1]!;
  return raw.startsWith("file://") ? fileURLToPath(raw) : raw;
}

/**
 * The workspace package (its directory name under `packages/`) whose code made the `ensureCollection` call that
 * `stack` was captured in; `null` when no package frame is found or the first one is `core`, which owns no collection
 * and appears first only when the module's own frame was lost across an `await`.
 */
export function owningPackage(stack: string): string | null {
  for (const line of stack.split("\n").slice(1)) {
    const file = frameFile(line);
    if (file === null || !file.startsWith(packagesDir)) continue;
    const inPackages = file.slice(packagesDir.length);
    if (PASS_THROUGH.some((p) => inPackages.startsWith(p))) continue;
    const owner = inPackages.split(sep)[0] ?? null;
    return owner === "core" ? null : owner;
  }
  return null;
}

function fieldOf(raw: Schema[string]): RecordedField {
  const def: FieldDefinition = typeof raw === "string" ? { type: raw } : raw;
  return { type: def.type, unique: def.unique === true };
}

interface Ensured {
  package: string;
  schema: Record<string, RecordedField>;
}

function hasEnsureCollection(value: unknown): value is { ensureCollection: Persistence["ensureCollection"] } {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "ensureCollection") === "function";
}

function recordingPersistence(ensured: Map<string, Ensured>): ModuleDefinition {
  return {
    ...persistenceSqlite,
    async setup(config, deps) {
      const instance = await persistenceSqlite.setup(config, deps);
      if (!hasEnsureCollection(instance))
        throw new Error("storage shapes: persistence/sqlite set up no ensureCollection");
      const original = instance.ensureCollection.bind(instance);
      instance.ensureCollection = (name, schema, options) => {
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 50;
        const stack = new Error("ensureCollection").stack ?? "";
        Error.stackTraceLimit = limit;
        const owner = owningPackage(stack);
        if (owner === null)
          throw new Error(`storage shapes: no workspace package owns the ensureCollection("${name}") call:\n${stack}`);
        const known = ensured.get(name);
        if (known !== undefined && known.package !== owner)
          throw new Error(`storage shapes: collection "${name}" is ensured by both ${known.package} and ${owner}`);
        const schemaOf = known?.schema ?? {};
        for (const [field, raw] of Object.entries(schema)) schemaOf[field] = fieldOf(raw);
        ensured.set(name, { package: owner, schema: schemaOf });
        return original(name, schema, options);
      };
      return instance;
    },
  };
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function tableShape(db: DatabaseSync, name: string): Pick<RecordedCollection, "columns" | "unique"> {
  const columns: Record<string, RecordedColumn> = {};
  for (const row of db.prepare(`PRAGMA table_info(${quoted(name)})`).all()) {
    columns[String(row.name)] = { type: String(row.type), notNull: row.notnull === 1, primaryKey: row.pk !== 0 };
  }
  const unique: Record<string, string[]> = {};
  for (const index of db.prepare(`PRAGMA index_list(${quoted(name)})`).all()) {
    if (index.unique !== 1) continue;
    const indexName = String(index.name);
    unique[indexName] = db
      .prepare(`PRAGMA index_info(${quoted(indexName)})`)
      .all()
      .map((c) => String(c.name));
  }
  return { columns: sortedKeys(columns), unique: sortedKeys(unique) };
}

interface BootPlan {
  config: KestrelConfigInput;
  modules: Record<string, ModuleDefinition>;
  pipelines: Awaited<ReturnType<typeof loadPipelines>>;
  root: string;
  keep: (name: string, owner: string) => boolean;
}

async function recordBoot(plan: (dir: string, persistence: ModuleDefinition) => Promise<BootPlan>): Promise<Recording> {
  const dir = mkdtempSync(join(tmpdir(), "kestrel-storage-shapes-"));
  try {
    const ensured = new Map<string, Ensured>();
    const { config, modules, pipelines, root, keep } = await plan(dir, recordingPersistence(ensured));
    const kestrel = await boot({ config, modules, pipelines, root, logger: silentLogger });
    await kestrel.stop();
    const db = new DatabaseSync(join(dir, "kestrel.db"), { readOnly: true });
    try {
      const out: Recording = {};
      for (const [name, { package: owner, schema }] of ensured) {
        if (!keep(name, owner)) continue;
        out[name] = { package: owner, schema: sortedKeys(schema), ...tableShape(db, name) };
      }
      return out;
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withFile(
  entry: KestrelConfigInput["modules"][number],
  key: string,
  value: string,
): KestrelConfigInput["modules"][number] {
  const config = typeof entry.config === "object" && entry.config !== null ? entry.config : {};
  return { ...entry, config: { ...config, [key]: value } };
}

async function exampleBoot(dir: string, persistence: ModuleDefinition): Promise<BootPlan> {
  const loaded = await loadConfig(join(example, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: null,
    modules: loaded.modules.map((m) => {
      if (m.use.endsWith("/kestrel-persistence-sqlite")) return withFile(m, "file", join(dir, "kestrel.db"));
      if (m.use.endsWith("/kestrel-replication-sqlite")) return withFile(m, "file", join(dir, "kestrel.db"));
      if (m.use.endsWith("/kestrel-blobstore-filesystem")) return withFile(m, "root", join(dir, "blobs"));
      return m;
    }),
  };
  const modules = Object.fromEntries(
    Object.entries(await loadModules(example, config)).map(([use, m]) => [
      use,
      m.name === persistenceSqlite.name ? persistence : m,
    ]),
  );
  const contentEntry = config.modules.find((m) => m.use.endsWith("/kestrel-content-default"));
  const contentConfig: unknown = contentEntry?.config;
  const types: unknown =
    typeof contentConfig === "object" && contentConfig !== null ? Reflect.get(contentConfig, "types") : undefined;
  const derived = new Set(typeof types === "object" && types !== null ? Object.keys(types) : []);
  return {
    config,
    modules,
    pipelines: await loadPipelines(example, loaded.pipelinesDir ?? "./pipelines"),
    root: example,
    keep: (name, owner) => !(owner === "content-default" && derived.has(name)),
  };
}

async function extraBoot(dir: string, persistence: ModuleDefinition): Promise<BootPlan> {
  const config: KestrelConfigInput = {
    modules: [
      { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: join(dir, "kestrel.db") } },
      { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
      { use: "@michaelthielemann/kestrel-events-queue", config: {} },
      { use: "@michaelthielemann/kestrel-authn-multi", config: { identifier: "username" } },
      {
        use: "@michaelthielemann/kestrel-mfa-totp",
        config: { secretKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
      },
      {
        use: "@michaelthielemann/kestrel-content-default",
        config: {
          locales: [...CONTENT_FIXTURE_LOCALES],
          defaultLocale: CONTENT_FIXTURE_LOCALES[0],
          types: CONTENT_FIXTURE_TYPES,
        },
      },
      {
        use: "@michaelthielemann/kestrel-workflow-default",
        config: {
          collections: {
            [CONTENT_FIXTURE_COLLECTION]: {
              field: "enum",
              initial: "a",
              live: "b",
              transitions: { go: { from: "a", to: "b" } },
            },
          },
        },
      },
      { use: "@michaelthielemann/kestrel-blobstore-filesystem", config: { root: join(dir, "blobs") } },
      { use: "@michaelthielemann/kestrel-transfer-default", config: {} },
      { use: "@michaelthielemann/kestrel-bulk-default", config: {} },
    ],
    triggers: [],
    http: null,
  };
  return {
    config,
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistence,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-queue": eventsQueue,
      "@michaelthielemann/kestrel-authn-multi": authnMulti,
      "@michaelthielemann/kestrel-mfa-totp": mfaTotp,
      "@michaelthielemann/kestrel-content-default": contentDefault,
      "@michaelthielemann/kestrel-workflow-default": workflowDefault,
      "@michaelthielemann/kestrel-blobstore-filesystem": blobstoreFilesystem,
      "@michaelthielemann/kestrel-transfer-default": transferDefault,
      "@michaelthielemann/kestrel-bulk-default": bulkDefault,
    },
    pipelines: [],
    root: workspace,
    keep: () => true,
  };
}

function merge(into: Recording, from: Recording): void {
  for (const [name, shape] of Object.entries(from)) {
    const known = into[name];
    if (known !== undefined && JSON.stringify(known) !== JSON.stringify(shape))
      throw new Error(`storage shapes: collection "${name}" has a different shape in the two recorded boots`);
    into[name] = shape;
  }
}

/** Boots the module set of `examples/minimal` and a second set with `events-queue`, `mfa-totp`, the fixed content model, `workflow-default` on it, `transfer-default` and `bulk-default`, and records every collection they ensure. */
export async function recordStorageShapes(): Promise<Recording> {
  const out: Recording = {};
  merge(out, await recordBoot(exampleBoot));
  merge(out, await recordBoot(extraBoot));
  return sortedKeys(out);
}
