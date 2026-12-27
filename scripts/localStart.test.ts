import { copyFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import backupBlobstore from "../packages/backup-blobstore/module.ts";
import { BLOBSTORE, type Blobstore } from "../packages/contracts/src/blobstore.ts";
import { PERSISTENCE, type Persistence } from "../packages/contracts/src/persistence2.ts";
import { endForeignLocks, holdForeignLock } from "../packages/contracts/src/testing/foreignLock.ts";
import { createFakeBlobstore } from "../packages/contracts/src/testing/fakeBlobstore.ts";
import { boot, type Kestrel } from "../packages/core/src/boot.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { KestrelConfigInput } from "../packages/core/src/defineConfig.ts";
import { defineModule } from "../packages/core/src/defineModule.ts";
import { definePipeline } from "../packages/core/src/definePipeline.ts";
import { loadConfig, loadModules, loadPipelines } from "../packages/core/src/load.ts";
import { silentLogger, type Logger } from "../packages/core/src/logger.ts";
import { unwrapOr } from "../packages/core/src/result.ts";
import persistenceSqlite from "../packages/persistence-sqlite/module.ts";
import replicationSqlite from "../packages/replication-sqlite/module.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import { withDataIn } from "./exampleData.ts";

const EXAMPLE = join(dirname(fileURLToPath(import.meta.url)), "..", "examples", "minimal");
const MARKER = "replica/replica.json";
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const running = new Set<Kestrel>();
afterEach(async () => {
  for (const kestrel of running) await kestrel.stop();
  running.clear();
  await endForeignLocks();
});

function recordedStore() {
  const held = createFakeBlobstore();
  const calls: string[] = [];
  const recorded =
    <A extends [string, ...unknown[]], R>(name: string, call: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(`${name} ${args[0]}`);
      return call(...args);
    };
  const blobs: Blobstore = {
    put: recorded("put", (...args: Parameters<Blobstore["put"]>) => held.put(...args)),
    get: recorded("get", (...args: Parameters<Blobstore["get"]>) => held.get(...args)),
    remove: recorded("remove", (...args: Parameters<Blobstore["remove"]>) => held.remove(...args)),
    move: recorded("move", (...args: Parameters<Blobstore["move"]>) => held.move(...args)),
    list: recorded("list", (...args: Parameters<Blobstore["list"]>) => held.list(...args)),
  };
  const module = defineModule({
    name: "blobstore/recorded",
    provides: [BLOBSTORE],
    requires: [],
    configSchema: z.unknown(),
    setup: async () => blobs,
  });
  const keys = async (): Promise<string[]> => unwrapOr(await held.list(""), []).map(({ key }) => key);
  return { held, calls, module, keys };
}

type Store = ReturnType<typeof recordedStore>;

const STEPS = ["sync", "snapshot", "listPoints", "readStatus", "prepareRestore", "checkRestored"]
  .map((step) => `replication.${step}`)
  .concat(["run", "listVersions", "restore", "checkRestored"].map((step) => `backup.${step}`));

async function started(
  store: Store,
  file: string,
  options: { localStart?: boolean; siteId?: string; without?: readonly string[]; logger?: Logger } = {},
): Promise<Kestrel> {
  const { localStart, siteId = "this-site", without = [], logger = silentLogger } = options;
  const kestrel = await boot({
    config: {
      modules: [
        { use: "blobs", config: {} },
        { use: "replication", config: { file, siteId } },
        { use: "backup", config: { file, source: file, key: "backups/site.db" } },
        { use: "persistence", config: { file } },
      ].filter(({ use }) => !without.includes(use)),
      triggers: [],
      http: null,
    },
    modules: {
      blobs: store.module,
      replication: replicationSqlite,
      backup: backupBlobstore,
      persistence: persistenceSqlite,
    },
    pipelines: STEPS.filter((step) => !without.includes(step.slice(0, step.indexOf(".")))).map((step) =>
      definePipeline({ name: step, steps: [step] }),
    ),
    logger,
    ...(localStart === undefined ? {} : { localStart }),
  });
  running.add(kestrel);
  await kestrel.start();
  return kestrel;
}

async function stopped(kestrel: Kestrel): Promise<void> {
  running.delete(kestrel);
  await kestrel.stop();
}

async function write(kestrel: Kestrel): Promise<void> {
  const db: Persistence = kestrel.contracts.get(PERSISTENCE);
  await db.ensureCollection("notes", { text: "string" });
  await db.createOne("notes", { text: "written" });
}

function databaseWith(file: string, rows: number): void {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x)");
  for (let i = 0; i < rows; i++) db.exec("INSERT INTO t VALUES (1)");
  db.close();
  olderThanTheNextBoot(file);
}

function olderThanTheNextBoot(file: string): void {
  const born = statSync(file).birthtimeMs;
  while (Date.now() <= born) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
}

const trigger = { kind: "http", name: "test" } as const;

describe("a local start of the storage modules", () => {
  it("calls the blob store neither at boot, nor while it runs and is asked to, nor when it stops", async () => {
    const store = recordedStore();
    const file = join(tempDir("kestrel-local-start-"), "site.db");
    databaseWith(file, 1);
    const kestrel = await started(store, file, { localStart: true });
    await write(kestrel);
    for (const step of STEPS) await kestrel.run(step, { trigger });
    await stopped(kestrel);
    expect(store.calls).toEqual([]);
  });

  it("starts on a store that belongs to another site and leaves that store as it is", async () => {
    const store = recordedStore();
    await store.held.put(MARKER, bytes('{"siteId":"deployed-site"}'));
    const file = join(tempDir("kestrel-local-start-"), "site.db");
    databaseWith(file, 1);
    const kestrel = await started(store, file, { localStart: true, siteId: "local-start" });
    await write(kestrel);
    await stopped(kestrel);
    expect(store.calls).toEqual([]);
    expect(await store.keys()).toEqual([MARKER]);
  });

  it.each([
    ["both modules", [], "replication/sqlite"],
    ["the replication alone", ["backup"], "replication/sqlite"],
    ["the backup alone", ["replication"], "backup/blobstore"],
  ])(
    "refuses to start without the database file, which the deployed app would bring back at its next start, with %s",
    async (_name, without, module) => {
      const store = recordedStore();
      const deployed = join(tempDir("kestrel-local-start-"), "site.db");
      databaseWith(deployed, 3);
      const app = await started(store, deployed);
      expect((await app.run("replication.sync", { trigger })).status).toBe(200);
      expect((await app.run("backup.run", { trigger })).status).toBe(200);
      await stopped(app);
      store.calls.length = 0;

      const file = join(tempDir("kestrel-local-start-"), "site.db");
      for (let start = 0; start < 2; start++) {
        const refusal: unknown = await started(store, file, { localStart: true, without }).then(
          () => null,
          (error: unknown) => error,
        );
        expect(refusal).toMatchObject({ module, code: "local-start-without-database" });
        expect(String(refusal)).toContain(
          `this is a local start (KESTREL_LOCAL_START or boot({ localStart })) and there is no database at ${file}`,
        );
        expect(String(refusal)).toContain("start the deployed app without either");
        expect(existsSync(file)).toBe(false);
      }
      expect(store.calls).toEqual([]);

      const restored = await started(store, file);
      await stopped(restored);
      const db = new DatabaseSync(file);
      expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 3 });
      db.close();
    },
  );

  it("starts without a database file when no module keeps a copy of it, as an ordinary start does", async () => {
    const file = join(tempDir("kestrel-local-start-"), "site.db");
    const kestrel = await started(recordedStore(), file, { localStart: true, without: ["replication", "backup"] });
    await write(kestrel);
    await stopped(kestrel);
    expect(existsSync(file)).toBe(true);
  });

  it("says in the status and the health that nothing is replicated, and carries no boot warning about it", async () => {
    const file = join(tempDir("kestrel-local-start-"), "site.db");
    databaseWith(file, 1);
    const kestrel = await started(recordedStore(), file, { localStart: true });
    const status = await kestrel.run("replication.readStatus", { trigger });
    expect(status.result).toMatchObject({
      generation: null,
      lastSyncAt: null,
      lastSnapshotAt: null,
      segmentsSinceSnapshot: 0,
      notes: [{ code: "local-start" }],
    });
    const note = String(boundaryCast<{ note: unknown }>(status.result, "json").note);
    expect(note).toContain("neither restored from the replica nor replicated into it");
    expect(kestrel.health()).toMatchObject({ ok: true, restartRequired: false });
    expect(kestrel.health().modules.find(({ module }) => module === "replication/sqlite")).toEqual({
      module: "replication/sqlite",
      ok: true,
      note,
    });
    expect(kestrel.warnings).toEqual([]);
  });

  it.each([
    "replication.sync",
    "replication.snapshot",
    "replication.listPoints",
    "replication.prepareRestore",
    "backup.run",
    "backup.restore",
    "backup.listVersions",
  ])("refuses %s as not running, without asking for a retry", async (step) => {
    const file = join(tempDir("kestrel-local-start-"), "site.db");
    databaseWith(file, 1);
    const kestrel = await started(recordedStore(), file, { localStart: true });
    const answer = await kestrel.run(step, { trigger });
    expect([answer.status, answer.code, answer.details?.reason]).toEqual([503, "TRANSIENT", "local-start"]);
    expect(answer.error).toContain("local start");
  });

  it("still holds the lock of its database file against another process", async () => {
    const file = join(tempDir("kestrel-local-start-"), "site.db");
    databaseWith(file, 1);
    await holdForeignLock(file);
    await expect(started(recordedStore(), file, { localStart: true })).rejects.toThrow(/another process/i);
  });
});

describe("a deployed start of the storage modules", () => {
  it("restores its own data after a copy wrote a newer generation beside it, once it took a snapshot of its own", async () => {
    const store = recordedStore();
    const dir = tempDir("kestrel-local-start-");
    const file = join(dir, "site.db");
    databaseWith(file, 1);
    const app = await started(store, file);
    expect((await app.run("replication.sync", { trigger })).status).toBe(200);
    const copy = join(dir, "copy.db");
    databaseWith(copy, 1);
    await stopped(await started(store, copy));

    await write(app);
    expect((await app.run("replication.snapshot", { trigger })).status).toBe(200);
    await stopped(app);

    const restored = join(tempDir("kestrel-local-start-"), "site.db");
    await stopped(await started(store, restored));
    const db = new DatabaseSync(restored);
    expect(db.prepare("SELECT text FROM notes").all()).toEqual([{ text: "written" }]);
    db.close();
  });

  it("writes the marker of its site, fills the replica and refuses the replica of another site", async () => {
    const store = recordedStore();
    const file = join(tempDir("kestrel-local-start-"), "site.db");
    databaseWith(file, 1);
    const kestrel = await started(store, file);
    expect(await store.keys()).toEqual([MARKER]);
    await write(kestrel);
    await stopped(kestrel);
    expect((await store.keys()).some((key) => key.endsWith("/sealed.json"))).toBe(true);
    await expect(started(store, file, { siteId: "another-site" })).rejects.toThrow(/belong to another site/);
  });
});

describe("a local start of the example project", () => {
  const USE = "@michaelthielemann/kestrel-blobstore-filesystem";

  async function example(dir: string, store: Store, localStart: boolean): Promise<Kestrel> {
    const config: KestrelConfigInput = {
      ...withDataIn(await loadConfig(join(EXAMPLE, "kestrel.config.ts")), dir),
      http: null,
    };
    const modules = { ...(await loadModules(EXAMPLE, config)), [USE]: store.module };
    const kestrel = await boot({
      config,
      modules,
      pipelines: await loadPipelines(EXAMPLE, "pipelines"),
      root: EXAMPLE,
      logger: silentLogger,
      localStart,
    });
    running.add(kestrel);
    await kestrel.start();
    return kestrel;
  }

  it("leaves the files of the deployed site alone, also those its modules have work for at a start", async () => {
    const store = recordedStore();
    const dir = tempDir("kestrel-local-start-");
    const app = await example(dir, store, false);
    const run = async (
      pipeline: string,
      input: object,
      headers: Record<string, string> = {},
    ): Promise<Record<string, unknown>> => {
      const answer = await app.run(pipeline, { trigger, headers, ...input });
      expect(answer.status, `${pipeline}: ${answer.error ?? ""}`).toBeLessThan(300);
      return boundaryCast<Record<string, unknown>>(answer.result, "json");
    };
    const login = { username: "admin", password: "kestrel-demo" };
    const headers = { authorization: `Bearer ${String((await run("login", { body: login, payload: login })).token)}` };
    for (const slug of ["about", "contact"]) {
      const page = { slug, title: slug, status: "published" };
      await run("createPage", { body: page, payload: page }, headers);
    }
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    for (const filename of ["kept.png", "deleted.png"]) {
      const file = {
        field: "file",
        filename,
        contentType: "image/png",
        size: png.byteLength,
        data: filename === "kept.png" ? png : Buffer.concat([png, Buffer.from([0])]),
      };
      await run("uploadMedia", { files: [file] }, headers);
    }
    await stopped(app);

    const file = join(dir, "kestrel.db");
    const db = new DatabaseSync(file);
    db.exec(
      "UPDATE media_items SET status = 'removing' WHERE filename = 'deleted.png'; DELETE FROM images_variants; DELETE FROM delivery_publish_status WHERE path LIKE '%contact%'",
    );
    expect(Number(db.prepare("SELECT count(*) AS n FROM media_items WHERE status = 'removing'").get()?.n)).toBe(1);
    db.exec("UPDATE delivery_publish_status SET staleAt = 1, staleToken = 'due', staleRetryAt = 1, staleAttempts = 0");
    db.close();
    const before = await store.keys();
    const copy = tempDir("kestrel-local-start-");
    copyFileSync(file, join(copy, "kestrel.db"));
    store.calls.length = 0;

    const local = await example(copy, store, true);
    const sizes = [{ name: "tiny", width: 16, height: 16, fit: "cover", format: "webp", quality: 80 }];
    expect(
      await local.run("registerImageSizesBoot", {
        trigger: { kind: "event", name: "boot" },
        body: { sizes },
        payload: { sizes },
      }),
    ).toMatchObject({ status: 200 });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await stopped(local);
    expect(store.calls).toEqual([]);
    expect(await store.keys()).toEqual(before);
    const copied = new DatabaseSync(join(copy, "kestrel.db"));
    expect(Number(copied.prepare("SELECT count(*) AS n FROM media_items WHERE status = 'removing'").get()?.n)).toBe(1);
    expect(
      Number(copied.prepare("SELECT count(*) AS n FROM delivery_publish_status WHERE staleToken = 'due'").get()?.n),
    ).toBeGreaterThan(0);
    copied.close();
    expect(existsSync(join(copy, "blobs"))).toBe(false);

    const again = await example(dir, store, false);
    const due = [/^remove media\//, /^put media-variants\//, /^put site\/.*about/, /^list site\/$/];
    await vi.waitFor(() => expect(due.filter((work) => !store.calls.some((call) => work.test(call)))).toEqual([]), {
      timeout: 20_000,
      interval: 50,
    });
    await stopped(again);
    expect(store.calls.filter((call) => call.startsWith("put replica/"))).not.toEqual([]);
  }, 60_000);
});
