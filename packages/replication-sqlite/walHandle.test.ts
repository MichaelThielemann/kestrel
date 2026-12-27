import type { FileHandle } from "node:fs/promises";
import type * as FsPromisesModule from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok, type Result } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, type Replication } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const opened = vi.hoisted(() => ({ wal: [] as Array<WeakRef<FileHandle>> }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (String(args[0]).endsWith("-wal")) opened.wal.push(new WeakRef(handle));
      return handle;
    },
  };
});

setFlagsFromString("--expose-gc");
const collectGarbage = boundaryCast<() => void>(runInNewContext("gc"), "host");

const open: Array<Replication | DatabaseSync> = [];

afterEach(async () => {
  for (const item of open.splice(0)) item.close();
  for (const ref of opened.wal.splice(0)) await ref.deref()?.close();
});

function setup() {
  const file = join(tempDir("kestrel-repl-wal-handle-"), "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY)");
  const blobs = new Map<string, Uint8Array>();
  const store = { put: async (): Promise<Result<void, never>> => ok() };
  const blobstore: Blobstore = {
    put: async (key, data) => {
      blobs.set(key, new Uint8Array(data));
      return store.put();
    },
    get: async (key) => ok(blobs.get(key) ?? null),
    remove: async (key) => {
      blobs.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, size: value.byteLength }))),
  };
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
    blobstore,
  );
  open.push(repl, app);
  return { repl, store, insert: () => app.exec("INSERT INTO t DEFAULT VALUES") };
}

describe("the handle a sync reads the write-ahead log with", () => {
  it("is not left to the garbage collector while the store never answers, also after the replication was closed", async () => {
    const { repl, store, insert } = setup();
    expectOk(await repl.sync());
    opened.wal.splice(0);
    insert();
    const called = new Promise<void>((resolve) => {
      store.put = () => {
        resolve();
        return new Promise(() => undefined);
      };
    });
    void repl.sync();
    await called;
    for (const step of ["running", "closed"]) {
      if (step === "closed") for (const item of open.splice(0)) item.close();
      for (let i = 0; i < 5; i++) {
        await wait(5);
        collectGarbage();
      }
      expect(
        opened.wal.map((ref) => (ref.deref()?.fd ?? -1) >= 0),
        step,
      ).toEqual([true]);
    }
  });

  it("is closed as soon as the store has answered", async () => {
    const { repl, insert } = setup();
    insert();
    expectOk(await repl.sync());
    insert();
    expectOk(await repl.sync());
    expect(opened.wal.length).toBeGreaterThan(1);
    expect(opened.wal.map((ref) => ref.deref()?.fd ?? -1).filter((fd) => fd >= 0)).toEqual([]);
  });
});
