import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "../packages/contracts/src/blobstore.ts";
import { databaseLossState } from "../packages/contracts/src/helpers/database-file.ts";
import { storageFailure } from "../packages/contracts/src/helpers/storage-reason.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { definePipeline } from "../packages/core/src/definePipeline.ts";
import type { Deps } from "../packages/core/src/defineModule.ts";
import { failure } from "../packages/core/src/errors.ts";
import { silentLogger } from "../packages/core/src/logger.ts";
import { err, ok } from "../packages/core/src/result.ts";
import { runPipeline } from "../packages/core/src/testing/runPipeline.ts";
import { createBackupBlobstore } from "../packages/backup-blobstore/impl.ts";
import backupBlobstore, { configSchema as backupConfigSchema } from "../packages/backup-blobstore/module.ts";
import {
  createReplicationSqlite,
  REPLICATION_NOTE_CODES,
  siteMarkerKey,
  type ReplicationNote,
} from "../packages/replication-sqlite/impl.ts";
import replicationSqlite, { configSchema as replicationConfigSchema } from "../packages/replication-sqlite/module.ts";
import { createValidator } from "../packages/validate-jsonschema/impl.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const HOUR = 3_600_000;
const BACKED_UP_AT = Date.parse("2026-01-02T03:04:05.006Z");

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function folder(): { dir: string; file: string } {
  const dir = tempDir("kestrel-notes-");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "site.db") };
}

function database(file: string): void {
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
  db.close();
}

function memory() {
  const held = new Map<string, Uint8Array>();
  const state: { refuses: (prefix: string) => boolean } = { refuses: () => false };
  const blobs: Blobstore = {
    async put(key, data) {
      held.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => ok(held.get(key) ?? null),
    remove: async (key) => {
      held.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      state.refuses(prefix)
        ? err(
            failure("TRANSIENT", "blobstore/s3: could not list the files: access denied", {
              cause: new Error("ListObjectsV2 403"),
              hint: "give the access key the right to list",
            }),
          )
        : ok(
            [...held].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
          ),
  };
  return { blobs, held, state };
}

function prepare(file: string, by: "replication" | "backup", good = true): void {
  const prepared = by === "backup" ? `${file}.restore-pending` : `${file}.restore`;
  if (good) database(prepared);
  else writeFileSync(prepared, "not a database");
  if (by === "backup") writeFileSync(`${file}.restore-marker`, "backups/db\nsqlite");
  else writeFileSync(`${file}.restore-staged`, file);
}

async function boot(dir: string, file: string, blobs: Blobstore, behindBackup = false, restoreOnStart = behindBackup) {
  const errors: Array<Record<string, unknown> | undefined> = [];
  const deps: Deps = {
    get: <T>(): T => boundaryCast<T>(blobs, "host"),
    find: <T>(): T | undefined => undefined,
    logger: { ...silentLogger, error: (_message, data) => void errors.push(data) },
    root: dir,
    bootStartedAt: Date.now() + 60_000,
    eventTriggers: [],
  };
  if (behindBackup) {
    const backup = await backupBlobstore.setup(
      backupConfigSchema.parse({ file, source: `${file}.snapshot`, key: "backups/db", restoreOnStart: true }),
      deps,
    );
    cleanups.push(() => backupBlobstore.teardown?.(backup));
  }
  const instance = await replicationSqlite.setup(
    replicationConfigSchema.parse({ file, prefix: "replica/", siteId: "test-site", restoreOnStart }),
    deps,
  );
  cleanups.push(() => replicationSqlite.teardown?.(instance));
  const run = async (step: string, body = {}): Promise<unknown> => {
    const answer = await runPipeline(
      definePipeline({ name: "notes", steps: [step] }),
      { body },
      { modules: [{ module: replicationSqlite, instance }] },
    );
    expect(answer.error).toBeUndefined();
    return answer.result;
  };
  const status = async (): Promise<{ note: string | null; notes: ReplicationNote[] }> => {
    const result = await run("replication.readStatus");
    const schema = boundaryCast<Record<string, unknown>>(
      replicationSqlite.describe?.(instance).readStatus?.output,
      "host",
    );
    const validator = await createValidator(
      { schemas: { "replication.status": schema }, maxDepth: 20, maxNodes: 2000 },
      dir,
      silentLogger,
    );
    expect(validator.check("replication.status", result)).toEqual({ ok: true, problems: [] });
    validator.close();
    return boundaryCast<{ note: string | null; notes: ReplicationNote[] }>(result, "host");
  };
  return { instance, run, status, errors };
}

const beside = (dir: string, infix: string): string =>
  join(dir, readdirSync(dir).find((name) => name.includes(infix) && !/-(wal|shm)$/.test(name)) ?? "missing");

describe("the facts of the replication notes", () => {
  it("restore-prepared names the generation, its time and the files of a restore prepared in this process", async () => {
    const { dir, file } = folder();
    database(file);
    const app = await boot(dir, file, memory().blobs);
    await app.run("replication.snapshot");
    const prepared = boundaryCast<{ generation: string; at: number; file: string }>(
      await app.run("replication.prepareRestore"),
      "host",
    );
    const { note, notes } = await app.status();
    expect(notes).toEqual([
      {
        code: "restore-prepared",
        text: "replication/sqlite: a restore is prepared; restart the process on this disk to apply it (a new instance on an empty disk never sees it)",
        deferred: false,
        preparedBy: "replication",
        preparedFile: prepared.file,
        markerFile: `${file}.restore-staged`,
        generation: prepared.generation,
        restoreTo: prepared.at,
      },
    ]);
    expect(note).toBe(notes[0]?.text);
    expect([existsSync(prepared.file), existsSync(`${file}.restore-staged`)]).toEqual([true, true]);
  });

  it("restore-prepared names the files of a restore that the start had to put off", async () => {
    const { dir, file } = folder();
    database(file);
    prepare(file, "replication");
    const other = { saved: true };
    databaseLossState(file).savers.add(other);
    cleanups.push(() => databaseLossState(file).savers.delete(other));
    const { notes } = await (await boot(dir, file, memory().blobs)).status();
    expect(notes).toEqual([
      {
        code: "restore-prepared",
        text: expect.stringContaining("is waiting and was not applied") as unknown,
        deferred: true,
        preparedBy: "replication",
        preparedFile: `${file}.restore`,
        markerFile: `${file}.restore-staged`,
      },
    ]);
  });

  it("restore-applied names the database it replaced", async () => {
    const { dir, file } = folder();
    database(file);
    prepare(file, "backup");
    const { notes } = await (await boot(dir, file, memory().blobs)).status();
    expect(notes).toEqual([
      {
        code: "restore-applied",
        text: expect.stringContaining(`the database that was there is kept as ${beside(dir, ".previous-")}`) as unknown,
        replacedDatabase: true,
        file,
        previousFile: beside(dir, ".previous-"),
      },
    ]);
  });

  it("restore-applied names no replaced database where there was none", async () => {
    const { dir, file } = folder();
    prepare(file, "backup");
    const { notes } = await (await boot(dir, file, memory().blobs)).status();
    expect(notes).toEqual([
      {
        code: "restore-applied",
        text: expect.stringContaining("there was no database before") as unknown,
        replacedDatabase: false,
        file,
      },
    ]);
  });

  it("restore-superseded names the file that was set aside", async () => {
    const { dir, file } = folder();
    database(file);
    prepare(file, "replication");
    prepare(file, "backup");
    const { notes } = await (await boot(dir, file, memory().blobs)).status();
    expect(notes).toEqual([
      {
        code: "restore-superseded",
        text: expect.stringContaining("were both prepared") as unknown,
        setAsideFile: beside(dir, ".restore-superseded-"),
      },
    ]);
  });

  it.each(["replication", "backup"] as const)(
    "restore-rejected names who prepared the file of %s and where it is",
    async (preparedBy) => {
      const { dir, file } = folder();
      database(file);
      prepare(file, preparedBy, false);
      const { notes } = await (await boot(dir, file, memory().blobs)).status();
      expect(notes).toEqual([
        {
          code: "restore-rejected",
          text: expect.stringContaining("failed its check") as unknown,
          preparedBy,
          setAsideFile: beside(dir, ".restore-rejected-"),
        },
      ]);
    },
  );

  async function filledFromBackup(versions: number) {
    const { dir, file } = folder();
    const { blobs, held, state } = memory();
    held.set(siteMarkerKey("replica/"), new TextEncoder().encode(JSON.stringify({ siteId: "test-site" })));
    const source = join(dir, "source.db");
    database(source);
    expect(
      (
        await createBackupBlobstore(
          { file: source, key: "backups/db", restoreOnStart: false, versions },
          blobs,
          () => BACKED_UP_AT,
        ).backup()
      ).ok,
    ).toBe(true);
    const replica = createReplicationSqlite(
      replicationConfigSchema.parse({ file: source, prefix: "replica/", siteId: "test-site" }),
      blobs,
    );
    const synced = await replica.sync();
    replica.close();
    if (!synced.ok) throw new Error(synced.error.message);
    return { generation: synced.value.generation, state, start: () => boot(dir, file, blobs, true) };
  }

  it.each([
    [1, BACKED_UP_AT],
    [0, null],
  ])(
    "replica-unused names the time of the data, the generation and how long it is kept, with versions: %s",
    async (versions, dataAt) => {
      const { generation, start } = await filledFromBackup(versions);
      const before = Date.now();
      const { notes } = await (await start()).status();
      const [note] = notes;
      expect(note).toEqual({
        code: "replica-unused",
        text: expect.stringContaining(`kestrel restore --generation ${generation}`) as unknown,
        dataAt,
        replicaChecked: true,
        generation,
        keptUntil: expect.any(Number) as unknown,
      });
      if (note?.code !== "replica-unused" || !note.replicaChecked) throw new Error("the replica was not checked");
      expect(note.keptUntil - before).toBeGreaterThanOrEqual(48 * HOUR);
      expect(note.text).toContain(new Date(note.keptUntil).toISOString());
    },
  );

  it("replica-unused names no generation when the replica cannot be listed, and logs the cause and the hint", async () => {
    const { state, start } = await filledFromBackup(1);
    state.refuses = (prefix) => prefix.startsWith("replica/gen/");
    const app = await start();
    const { notes } = await app.status();
    expect(notes[0]).toEqual({
      code: "replica-unused",
      text: expect.stringContaining(
        "the replica could not be checked (blobstore/s3: could not list the files: access denied)",
      ) as unknown,
      dataAt: BACKED_UP_AT,
      replicaChecked: false,
    });
    expect(app.errors).toEqual([
      expect.objectContaining({
        cause: expect.stringContaining("ListObjectsV2 403") as unknown,
        hint: "give the access key the right to list",
      }),
    ]);
  });

  it("superseded-generation names both generations, the end of the other process and how long its data is kept", async () => {
    const { dir, file } = folder();
    const { blobs, held } = memory();
    const source = join(dir, "source.db");
    database(source);
    const generations: string[] = [];
    for (let i = 0; i < 2; i++) {
      const replica = createReplicationSqlite(
        replicationConfigSchema.parse({ file: source, prefix: "replica/", siteId: "test-site" }),
        blobs,
      );
      const synced = await replica.sync();
      replica.close();
      if (!synced.ok) throw new Error(synced.error.message);
      generations.push(synced.value.generation);
    }
    const [supersededGeneration = "", generation = ""] = generations;
    held.set(
      `replica/gen/${generation}/supersedes.json`,
      new TextEncoder().encode(JSON.stringify({ generation: supersededGeneration, sealedAt: BACKED_UP_AT })),
    );
    const { notes } = await (await boot(dir, file, blobs, false, true)).status();
    expect(notes).toEqual([
      {
        code: "superseded-generation",
        text: expect.stringContaining(`kestrel restore --generation ${supersededGeneration}`) as unknown,
        generation,
        supersededGeneration,
        sealedAt: BACKED_UP_AT,
        keptUntil: expect.any(Number) as unknown,
      },
    ]);
  });

  it("write-back-failed passes the schema with its reason and its times", async () => {
    const { dir, file } = folder();
    database(file);
    const app = await boot(dir, file, memory().blobs);
    await app.run("replication.sync");
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
    const original = StatementSync.prototype.get;
    vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
      this: StatementSync,
      ...args: Parameters<typeof original>
    ) {
      if (this.sourceSQL.includes("wal_checkpoint"))
        throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      return original.apply(this, args);
    });
    const writer = new DatabaseSync(file);
    writer.exec("INSERT INTO t VALUES (2)");
    writer.close();
    await app.run("replication.sync");
    expect((await app.status()).notes).toEqual([
      expect.objectContaining({
        code: "write-back-failed",
        reason: "storage-full",
        failing: true,
        since: expect.any(Number) as unknown,
        shippedUntil: expect.any(Number) as unknown,
      }),
    ]);
  });

  it("snapshot-failed passes the schema with its reason, its attempts and its times", async () => {
    const { dir, file } = folder();
    database(file);
    const { blobs } = memory();
    const app = await boot(dir, file, blobs);
    await app.run("replication.sync");
    const put = blobs.put.bind(blobs);
    blobs.put = async (key, ...rest) =>
      key.endsWith("/snapshot.db")
        ? err(storageFailure("upload", Object.assign(new Error("full"), { code: "ENOSPC" })))
        : put(key, ...rest);
    await expect(app.run("replication.snapshot")).rejects.toThrow("no space left");
    expect((await app.status()).notes).toEqual([
      {
        code: "snapshot-failed",
        text: expect.stringContaining("no space left") as unknown,
        reason: "storage-full",
        attempts: 1,
        since: expect.any(Number) as unknown,
        nextAttemptAt: expect.any(Number) as unknown,
        shippedUntil: expect.any(Number) as unknown,
      },
    ]);
  });

  it("the schema refuses a note without the facts of its code", async () => {
    const { dir, file } = folder();
    database(file);
    const { instance } = await boot(dir, file, memory().blobs);
    const output = boundaryCast<{ properties: { notes: { items: Record<string, unknown> } } }>(
      replicationSqlite.describe?.(instance).readStatus?.output,
      "host",
    );
    const validator = await createValidator(
      { schemas: { "replication.note": output.properties.notes.items }, maxDepth: 20, maxNodes: 2000 },
      dir,
      silentLogger,
    );
    const withFacts = [
      "replica-unused",
      "restore-applied",
      "restore-prepared",
      "restore-rejected",
      "restore-superseded",
      "snapshot-failed",
      "superseded-generation",
      "write-back-failed",
    ];
    const accepted = Object.keys(REPLICATION_NOTE_CODES).filter(
      (code) => validator.check("replication.note", { code, text: "text" }).ok,
    );
    validator.close();
    expect(accepted.sort()).toEqual(
      Object.keys(REPLICATION_NOTE_CODES)
        .filter((code) => !withFacts.includes(code))
        .sort(),
    );
  });
});
