import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireInstanceLock } from "@michaelthielemann/kestrel-contracts/helpers/instance-lock";
import { endForeignLocks, holdForeignLock } from "@michaelthielemann/kestrel-contracts/testing/foreignLock";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { isKestrelBootError } from "@michaelthielemann/kestrel/errors";
import { instanceLockFile, type InstanceLock } from "@michaelthielemann/kestrel/instanceLock";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import "@michaelthielemann/kestrel-contracts/keptFields";
import type { PersistenceSqlite } from "./impl.ts";
import module, { configSchema, type PersistenceSqliteInstance } from "./module.ts";
import { tempDir as makeTempDir } from "../../test-fixtures/tempDir.ts";

const deps: Deps = {
  get<T>(contract: Contract<T>): T {
    throw new Error(`no provider for "${contract.name}"`);
  },
  find: <T>(): T | undefined => undefined,
  logger: silentLogger,
  root: process.cwd(),
  eventTriggers: [],
};

async function boot(): Promise<PersistenceSqlite> {
  const instance = boundaryCast<PersistenceSqlite>(
    await module.setup(configSchema.parse({ file: ":memory:", acquireTimeoutMs: 15000 }), deps),
    "host",
  );
  await instance.ensureCollection("t", { a: "string" });
  return instance;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("persistence/sqlite module via runPipeline", () => {
  it("createOne stores the body and findOne reads it back by params.id", async () => {
    const instance = await boot();
    const create = definePipeline({ name: "create", steps: ["persistence.createOne:t"] });
    const created = await runPipeline(create, { body: { a: "x" } }, { modules: [{ module, instance }] });
    expect(created.status).toBe(200);
    const id = boundaryCast<{ id: string }>(created.result, "host").id;

    const find = definePipeline({ name: "find", steps: ["persistence.findOne:t"] });
    const found = await runPipeline(find, { params: { id } }, { modules: [{ module, instance }] });
    expect(found.status).toBe(200);
    expect(found.result).toEqual({ id, a: "x" });
    instance.close();
  });

  it("createOne and updateOne store a text without what no text column holds and say so", async () => {
    const instance = await boot();
    const _corrected = {
      corrections: [{ path: "/a", changes: ["control-characters"], removed: ["U+0000", "U+D800"], written: "x\u0007" }],
      total: 1,
    };
    const create = definePipeline({ name: "create", steps: ["persistence.createOne:t"] });
    const created = await runPipeline(
      create,
      { body: { a: "\u0000x\ud800\u0007" } },
      { modules: [{ module, instance }] },
    );
    expect(created).toMatchObject({ status: 200, result: { a: "x\u0007", _corrected } });
    const { id } = boundaryCast<{ id: string }>(created.result, "host");
    const update = definePipeline({ name: "update", steps: ["persistence.updateOne:t"] });
    expect(
      await runPipeline(
        update,
        { params: { id }, body: { a: "x\u0000\u0007\ud800" } },
        { modules: [{ module, instance }] },
      ),
    ).toMatchObject({ status: 200, result: { a: "x\u0007", _corrected } });
    expect(expectOk(await instance.findOne("t", { id }))).toEqual({ id, a: "x\u0007" });
    instance.close();
  });

  it("createOne and updateOne correct a text in a payload whose paths are very long together", async () => {
    const instance = await boot();
    await instance.ensureCollection("deep", { a: "json", b: "json", c: "json" });
    const under = (name: string) => ({ [name.repeat(9000)]: Array.from({ length: 400 }, () => "x") });
    const body = { a: under("a"), b: under("b"), c: { ...under("c"), text: "x\u0000" } };
    const _corrected = {
      corrections: [{ path: "/c/text", changes: ["control-characters"], removed: ["U+0000"], written: "x" }],
      total: 1,
    };
    const created = await runPipeline(
      definePipeline({ name: "create", steps: ["persistence.createOne:deep"] }),
      { body },
      { modules: [{ module, instance }] },
    );
    expect(created).toMatchObject({ status: 200, result: { _corrected } });
    const { id } = boundaryCast<{ id: string }>(created.result, "host");
    expect(
      await runPipeline(
        definePipeline({ name: "update", steps: ["persistence.updateOne:deep"] }),
        { params: { id }, body },
        { modules: [{ module, instance }] },
      ),
    ).toMatchObject({ status: 200, result: { _corrected } });
    instance.close();
  });

  it("createOne and updateOne correct a value of the query too, since they store it", async () => {
    const instance = await boot();
    const _corrected = {
      corrections: [{ path: "/a", changes: ["control-characters"], removed: ["U+0000"], written: "xy" }],
      total: 1,
    };
    const create = definePipeline({ name: "create", steps: ["persistence.createOne:t"] });
    const created = await runPipeline(create, { query: { a: "x\u0000y" } }, { modules: [{ module, instance }] });
    expect(created).toMatchObject({ status: 200, result: { a: "xy", _corrected } });
    const { id } = boundaryCast<{ id: string }>(created.result, "host");
    const update = definePipeline({ name: "update", steps: ["persistence.updateOne:t"] });
    expect(
      await runPipeline(update, { params: { id }, query: { a: "x\u0000y" } }, { modules: [{ module, instance }] }),
    ).toMatchObject({ status: 200, result: { a: "xy", _corrected } });
    instance.close();
  });

  it("createOne and updateOne store nothing for a caller that sends a column it does not see, in the body or in the query", async () => {
    const instance = await boot();
    await instance.ensureCollection("u", { a: "string", secret: "string" });
    const row = expectOk(await instance.createOne("u", { a: "x", secret: "kept" }));
    const keep = { "test.keep": async (ctx: Context) => ok({ ...ctx, keptFields: { except: ["a"] } }) };
    const run = (step: string, input: Record<string, unknown>) =>
      runPipeline(definePipeline({ name: "write", steps: ["test.keep", `persistence.${step}:u`] }), input, {
        modules: [{ module, instance }],
        steps: keep,
        writes: { "test.keep": ["keptFields"] },
      });
    const sent = [{ body: { a: "y", secret: "z" } }, { body: { a: "y" }, query: { secret: "z" } }];
    for (const input of sent) {
      for (const step of ["createOne", "updateOne"]) {
        expect(await run(step, { params: { id: row.id }, ...input })).toMatchObject({
          status: 400,
          details: { reason: "kept-field", fields: [{ field: "secret" }] },
        });
      }
    }
    expect(expectOk(await instance.findMany("u", {})).items).toEqual([row]);
    expect((await run("updateOne", { params: { id: row.id }, body: { a: "y" } })).status).toBe(200);
    expect(expectOk(await instance.findOne("u", { id: String(row.id) }))).toEqual({ ...row, a: "y" });
    instance.close();
  });

  it("createOne rejects a non-object body as VALIDATION before the step runs", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "create-invalid", steps: ["persistence.createOne:t"] });
    const result = await runPipeline(
      pipeline,
      { body: boundaryCast<Record<string, unknown>>(JSON.parse("[]"), "json") },
      { modules: [{ module, instance }] },
    );
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
    instance.close();
  });

  it("findMany lists every document", async () => {
    const instance = await boot();
    expectOk(await instance.createOne("t", { a: "x" }));
    const pipeline = definePipeline({ name: "findMany", steps: ["persistence.findMany:t"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(boundaryCast<{ total: number }>(result.result, "host").total).toBe(1);
    instance.close();
  });

  it("updateOne patches the document named by params.id", async () => {
    const instance = await boot();
    const created = expectOk(await instance.createOne("t", { a: "x" }));
    const pipeline = definePipeline({ name: "update", steps: ["persistence.updateOne:t"] });
    const result = await runPipeline(
      pipeline,
      { params: { id: created.id }, body: { a: "y" } },
      { modules: [{ module, instance }] },
    );
    expect(result.status).toBe(200);
    expect(result.result).toEqual({ id: created.id, a: "y" });
    instance.close();
  });

  it("updateOne answers VALIDATION without params.id", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "update-no-id", steps: ["persistence.updateOne:t"] });
    const result = await runPipeline(pipeline, { body: { a: "y" } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
    instance.close();
  });

  it("deleteOne removes the document named by params.id", async () => {
    const instance = await boot();
    const created = expectOk(await instance.createOne("t", { a: "x" }));
    const pipeline = definePipeline({ name: "delete", steps: ["persistence.deleteOne:t"] });
    const result = await runPipeline(pipeline, { params: { id: created.id } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toEqual({ ok: true });
    instance.close();
  });

  it("checkpoint runs without a payload", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "checkpoint", steps: ["persistence.checkpoint"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    instance.close();
  });

  it("snapshot writes a copy of the database to the given file", async () => {
    const dir = makeTempDir("kestrel-sqlite-mod-");
    dirs.push(dir);
    const instance = await boot();
    const file = join(dir, "copy.db");
    const pipeline = definePipeline({ name: "snapshot", steps: [`persistence.snapshot:${file}`] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toEqual({ file });
    instance.close();
  });

  it("the checkpoint step awaits an async checkpoint() before the run ends", async () => {
    const real = await boot();
    let resolved = false;
    const instance: PersistenceSqlite = {
      ...real,
      checkpoint: async () => {
        await new Promise((r) => setTimeout(r, 20));
        resolved = true;
      },
    };
    const pipeline = definePipeline({ name: "checkpoint", steps: ["persistence.checkpoint"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(resolved).toBe(true);
    real.close();
  });

  it("the snapshot step awaits an async snapshot() before the run ends", async () => {
    const real = await boot();
    let resolved = false;
    const instance: PersistenceSqlite = {
      ...real,
      snapshot: async () => {
        await new Promise((r) => setTimeout(r, 20));
        resolved = true;
      },
    };
    const pipeline = definePipeline({ name: "snapshot", steps: ["persistence.snapshot:copy.db"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(resolved).toBe(true);
    real.close();
  });
});

const MODULE_URL = new URL("./module.ts", import.meta.url).href;
const children: ChildProcess[] = [];
const shares: InstanceLock[] = [];
afterEach(async () => {
  await endForeignLocks();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const share of shares.splice(0)) share.release();
});

function lockFileOf(file: string): string {
  const path = instanceLockFile(file);
  if (path === undefined) throw new Error(`${file} names no lock file`);
  return path;
}

function checksums(paths: readonly string[]): Record<string, string | null> {
  return Object.fromEntries(
    paths.map((path) => [
      path,
      existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null,
    ]),
  );
}

function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected setup to fail");
    },
    (error: unknown) => error,
  );
}

function holdInChild(file: string, dir: string): Promise<number> {
  const script = join(dir, "hold.mjs");
  writeFileSync(
    script,
    [
      `import module, { configSchema } from ${JSON.stringify(MODULE_URL)};`,
      `const logger = { step() {}, info() {}, warn() {}, error() {} };`,
      `const deps = { get() { throw new Error("no provider"); }, find: () => undefined, logger, root: process.cwd(), eventTriggers: [] };`,
      `const db = await module.setup(configSchema.parse({ file: process.argv[2] }), deps);`,
      `await db.ensureCollection("t", { a: "string" });`,
      `await db.createOne("t", { a: "held" });`,
      `process.stdout.write("ready\\n");`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script, file], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("ready\n") && child.pid !== undefined) resolve(child.pid);
    });
    child.on("exit", (code) => reject(new Error(`the holding process exited with ${String(code)}`)));
  });
}

function tempDir(): string {
  const dir = realpathSync(makeTempDir("kestrel-sqlite-lock-"));
  dirs.push(dir);
  return dir;
}

async function setUp(config: Record<string, unknown>): Promise<PersistenceSqliteInstance> {
  return boundaryCast<PersistenceSqliteInstance>(await module.setup(configSchema.parse(config), deps), "host");
}

describe("persistence/sqlite instance lock", () => {
  it("refuses a file that another process has set up, naming its host and PID, and leaves the database files unchanged", async () => {
    const dir = tempDir();
    const file = join(dir, "app.db");
    const pid = await holdInChild(file, dir);
    const files = [file, `${file}-wal`, `${file}-shm`];
    const before = checksums(files);

    const error = await failureOf(setUp({ file }));

    expect(isKestrelBootError(error)).toBe(true);
    expect(error).toMatchObject({ code: "instance-locked", module: "persistence/sqlite" });
    expect(String(error)).toContain(`pid ${pid}`);
    expect(String(error)).toContain(hostname());
    expect(String(error)).toContain("allowConcurrentProcesses: true");
    expect(checksums(files)).toEqual(before);
  });

  it("refuses before it creates the database file", async () => {
    const dir = tempDir();
    const file = join(dir, "app.db");
    await holdForeignLock(file);

    expect(await failureOf(setUp({ file }))).toMatchObject({ code: "instance-locked" });
    expect(readdirSync(dir).sort()).toEqual(["app.db.instance-lock", "app.db.instance-lock.info"]);
  });

  it("sets up beside another process's lock with allowConcurrentProcesses and leaves that lock as it is", async () => {
    const dir = tempDir();
    const file = join(dir, "app.db");
    await holdForeignLock(file);
    const held = readFileSync(`${lockFileOf(file)}.info`, "utf8");

    const db = await setUp({ file, allowConcurrentProcesses: true });
    await module.teardown!(db);

    expect(readFileSync(`${lockFileOf(file)}.info`, "utf8")).toBe(held);
  });

  it("reports itself exclusive unless allowConcurrentProcesses is set, an in-memory database included", async () => {
    const dir = tempDir();
    const shared = await setUp({ file: join(dir, "shared.db"), allowConcurrentProcesses: true });
    const own = await setUp({ file: join(dir, "own.db") });
    const memory = await setUp({ file: ":memory:" });
    expect([shared.exclusive, own.exclusive, memory.exclusive]).toEqual([false, true, true]);
    for (const db of [shared, own, memory]) await module.teardown!(db);
  });

  it("takes no lock for an in-memory database", async () => {
    const memoryEntries = () => readdirSync(process.cwd()).filter((name) => name.startsWith(":memory:"));
    expect(memoryEntries()).toEqual([]);
    const db = await setUp({ file: ":memory:" });
    expect(memoryEntries()).toEqual([]);
    expect(module.health!(db)).toEqual({ ok: true });
    await module.teardown!(db);
  });

  it("holds the lock beside the file until teardown, outside the database and its snapshots", async () => {
    const dir = tempDir();
    const file = join(dir, "app.db");
    const db = await setUp({ file });
    await db.ensureCollection("t", { a: "string" });
    expect(existsSync(lockFileOf(file))).toBe(true);

    const copy = join(dir, "copy.db");
    const run = await runPipeline(
      definePipeline({ name: "snapshot", steps: [`persistence.snapshot:${copy}`] }),
      {},
      { modules: [{ module, instance: db }] },
    );
    expect(run.status).toBe(200);
    expect(existsSync(`${copy}.instance-lock`)).toBe(false);
    const snapshot = new DatabaseSync(copy, { readOnly: true });
    const tables = boundaryCast<Array<{ name: string }>>(
      snapshot.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all(),
      "host",
    ).map((row) => row.name);
    snapshot.close();
    expect(tables).toEqual(["t"]);

    await module.teardown!(db);
    expect(existsSync(lockFileOf(file))).toBe(false);
  });

  it("reports a lock file that was deleted as needing a restart", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const dir = tempDir();
    const file = join(dir, "app.db");
    shares.push(acquireInstanceLock(file, { module: "test" }));
    const db = await setUp({ file });
    expect(module.health!(db)).toEqual({ ok: true });

    rmSync(lockFileOf(file));
    vi.advanceTimersByTime(5_000);

    expect(module.health!(db)).toMatchObject({ ok: false, restartRequired: true });
    await module.teardown!(db);
  });
});

describe("persistence/sqlite reportStorageFaults", () => {
  it("is on by default, and restartOnStorageFault is off", () => {
    const config = configSchema.parse({ file: ":memory:" });
    expect(config.reportStorageFaults).toBe(true);
    expect(config.restartOnStorageFault).toBe(false);
  });

  it("refuses restartOnStorageFault without reportStorageFaults", () => {
    const parsed = configSchema.safeParse({
      file: ":memory:",
      reportStorageFaults: false,
      restartOnStorageFault: true,
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(["restartOnStorageFault"]);
  });

  it("reaches the module's health() once a call fails with a full disk, and only with the option", async () => {
    for (const reportStorageFaults of [true, false]) {
      const db = await setUp({ file: ":memory:", reportStorageFaults });
      await db.ensureCollection("t", { a: "string" });
      await db.createOne("t", { id: "1", a: "x" });
      // eslint-disable-next-line @typescript-eslint/unbound-method -- captured to be re-invoked with an explicit `this` via `.call()` below
      const original = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function failingPrepare(this: DatabaseSync, sql: string) {
        if (sql.startsWith("UPDATE")) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
        return original.call(this, sql);
      };
      try {
        await expect(db.updateOne("t", "1", { a: "y" })).rejects.toThrow(/disk is full/);
      } finally {
        DatabaseSync.prototype.prepare = original;
      }
      expect(module.health!(db)).toEqual(
        reportStorageFaults
          ? {
              ok: false,
              reason: "persistence/sqlite: storage fault storage-full: no space left",
              restartRequired: false,
            }
          : { ok: true },
      );
      await module.teardown!(db);
    }
  });
});
