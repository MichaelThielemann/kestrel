import * as fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, restoreFromBlobs, restoreMarker, type Replication } from "./impl.ts";
import { applyModuleRestore } from "@michaelthielemann/kestrel-contracts/helpers/prepared-restore";
import { quotaError, quotaMkdirError } from "../../test-fixtures/quotaError.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const diskFull = vi.hoisted(() => ({ paths: new Set<string>(), code: "ENOSPC" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    mkdirSync(...args: Parameters<typeof actual.mkdirSync>) {
      const [path, options] = args;
      if (typeof path === "string" && diskFull.paths.has(path)) throw quotaMkdirError(path, options);
      return actual.mkdirSync(...args);
    },
    writeFileSync(...args: Parameters<typeof actual.writeFileSync>) {
      const [path, data] = args;
      if (
        typeof path === "string" &&
        [...diskFull.paths].some((full) => path.startsWith(full)) &&
        data instanceof Uint8Array
      ) {
        actual.writeFileSync(path, data.subarray(0, Math.floor(data.byteLength / 2)));
        throw diskFull.code === "EDQUOT"
          ? quotaError()
          : Object.assign(new Error(`${diskFull.code}: no space left on device, write '${path}'`), {
              code: diskFull.code,
            });
      }
      actual.writeFileSync(...args);
    },
  };
});

function memoryBlobs(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    put: async (key, data) => (blobs.set(key, new Uint8Array(data)), ok()),
    get: async (key) => ok(blobs.get(key) ?? null),
    remove: async (key) => (blobs.delete(key), ok()),
    move: async (from, to) => {
      const value = blobs.get(from);
      if (value !== undefined) blobs.set(to, value);
      blobs.delete(from);
      return ok();
    },
    list: async (prefix) =>
      ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, size: value.byteLength }))),
  };
}

const dirs: string[] = [];
const open: Array<Replication | DatabaseSync> = [];

afterEach(() => {
  diskFull.paths.clear();
  diskFull.code = "ENOSPC";
  for (const item of open.splice(0)) item.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = tempDir("kestrel-repl-write-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const insert = (n: number) => {
    for (let i = 0; i < n; i++) app.prepare("INSERT INTO t (v) VALUES (?)").run("x".repeat(500));
  };
  const blobs = memoryBlobs();
  const repl = createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: true,
    },
    blobs,
  );
  open.push(repl, app);
  return { dir, file, app, blobs, repl, insert };
}

const rows = (file: string): number => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n;
  } finally {
    db.close();
  }
};

describe("replication/sqlite prepareRestore and a disk that fills while it writes", () => {
  it("leaves no file that the next start would swap over the live database", async () => {
    const { dir, file, app, repl, insert } = setup();
    insert(200);
    expectOk(await repl.sync());
    diskFull.paths.add(restoreMarker(file));
    const refused = await repl.prepareRestore({});
    const error = expectErr(refused, "TRANSIENT");
    expect(error.message).toMatch(/could not write the restored image of generation \S+ \(\d+ bytes\): no space left$/);
    expect(JSON.stringify({ message: error.message, details: error.details })).not.toContain(dir);
    expect(errorData(error).cause).toContain(`write ${JSON.stringify(restoreMarker(file))}`);
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("live.db.restore"))).toEqual([]);
    expect((await repl.status()).pendingRestore).toBeNull();
    repl.close();
    app.close();
    open.splice(0);
    expect((await applyModuleRestore(file, "replication")).outcome).toBe("none");
    expect(rows(file)).toBe(200);
  });

  it("answers an exhausted quota the same way and marks the failure as a full disk", async () => {
    const { dir, file, repl, insert } = setup();
    insert(50);
    expectOk(await repl.sync());
    diskFull.code = "EDQUOT";
    diskFull.paths.add(restoreMarker(file));
    const error = expectErr(await repl.prepareRestore({}), "TRANSIENT");
    expect(error.message).toMatch(/could not write the restored image.*: no space left$/);
    expect(error.retryable).toBe(false);
    expect(error.details).toMatchObject({ reason: "storage-full", diskFull: true });
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("live.db.restore"))).toEqual([]);
  });

  it("answers an exhausted quota the same way when it keeps the folder of the restored file from being created", async () => {
    const { dir, blobs, repl, insert } = setup();
    insert(50);
    expectOk(await repl.sync());
    diskFull.paths.add(join(dir, "rebuilt"));
    const error = expectErr(await restoreFromBlobs(blobs, "replica/", {}, join(dir, "rebuilt", "app.db")), "TRANSIENT");
    expect(error.message).toMatch(/could not write the restored image.*: no space left$/);
    expect(error.details).toMatchObject({ reason: "storage-full", diskFull: true });
  });

  it("keeps the error that a file stands where a folder of the target belongs", async () => {
    const { dir, blobs, repl, insert } = setup();
    insert(5);
    expectOk(await repl.sync());
    fs.writeFileSync(join(dir, "taken"), "");
    await expect(restoreFromBlobs(blobs, "replica/", {}, join(dir, "taken", "data", "app.db"))).rejects.toThrow(
      /^ENOTDIR: not a directory, mkdir /,
    );
    await expect(restoreFromBlobs(blobs, "replica/", {}, join(dir, "taken", "app.db"))).rejects.toThrow(
      /^EEXIST: file already exists, mkdir /,
    );
  });

  it("can prepare the restore again once the disk has room", async () => {
    const { file, repl, insert } = setup();
    insert(50);
    expectOk(await repl.sync());
    diskFull.paths.add(restoreMarker(file));
    expect(await repl.prepareRestore({})).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    diskFull.paths.clear();
    expectOk(await repl.prepareRestore({}));
    expect(rows(restoreMarker(file))).toBe(50);
  });
});

describe("replication/sqlite applying a restore with a restore image left half written", () => {
  it("does not apply a partly written image, removes it and keeps the live database", async () => {
    const { dir, file, app, repl, insert } = setup();
    insert(20);
    expectOk(await repl.sync());
    repl.close();
    app.close();
    open.splice(0);
    const half = fs.readFileSync(file).subarray(0, 2048);
    fs.writeFileSync(`${restoreMarker(file)}.part`, half);
    expect((await applyModuleRestore(file, "replication")).outcome).toBe("none");
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("live.db.restore"))).toEqual([]);
    expect(rows(file)).toBe(20);
  });
});
