import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, type Result } from "@michaelthielemann/kestrel/result";
import { blobstoreOf, listGenerations } from "./replica.ts";
import type { ObjectStore } from "./store.ts";
import type { Target, TargetFacts, TargetStatus } from "./target.ts";
import { FIXTURE_REPLICA, previousRelease } from "./upgradeFixture.fixture.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

/** The environment variable naming a directory whose `node_modules` holds the published replication package of the previous-release fixture's release. */
export const PUBLISHED_RUNTIME_ENV = "KESTREL_OPS_PUBLISHED_RUNTIME";

/** The settings of a replication this fixture starts. */
export interface ReplicationSettings {
  file: string;
  prefix: string;
  checkpointBytes: number;
  checkpointSeconds: number;
  snapshotSeconds: number;
  retentionSeconds: number;
  restoreOnStart: boolean;
}

/** What an app uses of a replication instance of the published package. */
export interface PublishedInstance {
  sync(): Promise<Result<unknown, KestrelError>>;
  close(): void;
}

/** What an app's start and stop use of the published package's module: setup, attach and teardown, as the app host calls them. */
export interface PublishedModule {
  configSchema: { parse(value: unknown): unknown };
  setup(
    config: unknown,
    deps: { get(token: unknown): unknown; logger: PublishedLogger; bootStartedAt: number },
  ): Promise<PublishedInstance>;
  attach?(instance: PublishedInstance, kestrel: { describe(): { pipelines: [] } }): unknown;
  teardown(instance: PublishedInstance): Promise<void>;
}

/** The logger the published module writes to. */
export interface PublishedLogger {
  step(): void;
  info(): void;
  warn(): void;
  error(): void;
}

/** What the tests use of the published replication package: its module and the `impl` exports a replica round trip needs. */
export interface PublishedReplication {
  version: string;
  module: PublishedModule;
  restoreFromBlobs(
    blobs: Blobstore,
    prefix: string,
    target: { generation?: string; at?: number },
    outFile: string,
  ): Promise<Result<{ generation: string; at: number }, KestrelError>>;
  createReplicationSqlite(config: ReplicationSettings, blobs: Blobstore): PublishedInstance;
}

const SILENT: PublishedLogger = {
  step: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Loads the replication package installed under `dir` and refuses one whose version is not the previous-release fixture's. */
export async function loadPublishedReplication(dir: string): Promise<PublishedReplication> {
  const root = join(dir, "node_modules", "@michaelthielemann", "kestrel-replication-sqlite");
  const version = boundaryCast<{ version: string }>(
    JSON.parse(readFileSync(join(root, "package.json"), "utf8")),
    "json",
  ).version;
  if (version !== previousRelease.version)
    throw new Error(`${root} holds version ${version}, the fixture was written by ${previousRelease.version}`);
  const impl: unknown = await import(pathToFileURL(join(root, "dist", "impl.js")).href);
  const loaded: unknown = await import(pathToFileURL(join(root, "dist", "module.js")).href);
  const restore: unknown = typeof impl === "object" && impl !== null ? Reflect.get(impl, "restoreFromBlobs") : null;
  const create: unknown =
    typeof impl === "object" && impl !== null ? Reflect.get(impl, "createReplicationSqlite") : null;
  const replicationModule: unknown =
    typeof loaded === "object" && loaded !== null ? Reflect.get(loaded, "default") : null;
  if (typeof restore !== "function" || typeof create !== "function")
    throw new Error(`${root} exports no restoreFromBlobs and createReplicationSqlite`);
  if (
    typeof replicationModule !== "object" ||
    replicationModule === null ||
    typeof Reflect.get(replicationModule, "setup") !== "function" ||
    typeof Reflect.get(replicationModule, "teardown") !== "function"
  )
    throw new Error(`${root} has no module with setup and teardown`);
  return {
    version,
    ...boundaryCast<Omit<PublishedReplication, "version">>(
      { module: replicationModule, restoreFromBlobs: restore, createReplicationSqlite: create },
      "host",
    ),
  };
}

/**
 * An app on the published replication package of the previous-release fixture's release on an ephemeral disk: every start
 * runs the package's module as the app host does, so it rebuilds the missing database from the replica, reports a
 * restore from a generation placed with `origin.json` (the app runs no boot pipeline that reports it, so the module
 * takes it as handled at once) and acknowledges it in `applied.json` at its first sync. A stop seals the replica
 * through the module's teardown.
 */
export class PublishedRuntimeApp implements Target {
  readonly transport = "promote" as const;
  readonly dir = tempDir("kestrel-ops-published-app-");
  readonly file = join(this.dir, "disk", "kestrel.db");
  restoredFrom: string | null = null;
  private db: DatabaseSync | null = null;
  private instance: PublishedInstance | null = null;

  private readonly store: ObjectStore;
  private readonly published: PublishedReplication;

  constructor(store: ObjectStore, published: PublishedReplication) {
    this.store = store;
    this.published = published;
  }

  async describe(): Promise<TargetFacts> {
    return {
      kind: "fixture",
      packages: {
        ...previousRelease.packages,
        "@michaelthielemann/kestrel-replication-sqlite": this.published.version,
      },
    };
  }

  async status(): Promise<TargetStatus> {
    return this.db === null ? { state: "stopped", instances: 0 } : { state: "started", instances: 1 };
  }

  async start(): Promise<void> {
    if (this.db !== null) throw new Error("already running");
    const disk = join(this.dir, "disk");
    rmSync(disk, { recursive: true, force: true });
    mkdirSync(disk, { recursive: true });
    const blobs = blobstoreOf(this.store);
    const newest = (await listGenerations(this.store, FIXTURE_REPLICA)).at(-1);
    const replication = this.published.module;
    const config = replication.configSchema.parse({
      file: this.file,
      prefix: FIXTURE_REPLICA,
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 86400,
      retentionSeconds: 172800,
      restoreOnStart: true,
      allowConcurrentProcesses: true,
    });
    this.instance = await replication.setup(config, { get: () => blobs, logger: SILENT, bootStartedAt: Date.now() });
    replication.attach?.(this.instance, { describe: () => ({ pipelines: [] }) });
    this.restoredFrom = existsSync(this.file) ? (newest?.name ?? null) : null;
    this.db = new DatabaseSync(this.file);
    this.db.exec("PRAGMA journal_mode = WAL");
    await this.sync();
  }

  async waitReady(): Promise<boolean> {
    return this.db !== null;
  }

  async sync(): Promise<void> {
    const synced = await this.instance?.sync();
    if (synced && isErr(synced)) throw new Error(synced.error.message);
  }

  async stop(): Promise<{ stoppedAt: number }> {
    if (this.db !== null) await this.sync();
    const instance = this.instance;
    this.instance = null;
    if (instance !== null) await this.published.module.teardown(instance);
    this.db?.close();
    this.db = null;
    return { stoppedAt: Date.now() };
  }

  /** Runs `sql` on the app's database. */
  run(sql: string): void {
    if (this.db === null) throw new Error("not running");
    this.db.exec(sql);
  }

  dispose(): void {
    this.instance?.close();
    this.db?.close();
    this.instance = null;
    this.db = null;
    rmSync(this.dir, { recursive: true, force: true });
  }
}
