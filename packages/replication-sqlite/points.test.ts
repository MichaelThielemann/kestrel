import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, listReplica, LISTING_REUSE_MS, type Replication } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

function store(): Blobstore & { blobs: Map<string, Uint8Array>; lists: number } {
  const blobs = new Map<string, Uint8Array>();
  const self = {
    blobs,
    lists: 0,
    async put(key: string, data: Uint8Array) {
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    async get(key: string) {
      const blob = blobs.get(key);
      return ok(blob ? new Uint8Array(blob) : null);
    },
    async remove(key: string) {
      blobs.delete(key);
      return ok();
    },
    async move() {
      return err(failure("TRANSIENT", "not needed"));
    },
    async list(prefix: string) {
      self.lists += 1;
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
  return self;
}

const dirs: string[] = [];
const open: Replication[] = [];
afterEach(() => {
  for (const replication of open.splice(0)) replication.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function live(prefix = "replica/") {
  const dir = tempDir("kestrel-repl-points-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const clock = { at: Date.UTC(2026, 0, 1) };
  const blobs = store();
  const repl = createReplicationSqlite(
    {
      file,
      prefix,
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: false,
    },
    blobs,
    () => clock.at,
  );
  open.push(repl);
  const insert = (n: number): void => {
    for (let i = 0; i < n; i++) app.prepare("INSERT INTO t (v) VALUES (?)").run(`row-${i}`);
  };
  return { app, blobs, repl, insert, clock };
}

const fresh = async (blobs: Blobstore, prefix = "replica/"): Promise<unknown> =>
  expectOk(await listReplica(blobs, prefix)).points;

describe("replication/sqlite restore points", () => {
  it("answers from the listing of the last sync while the instance writes nothing, with the points a new listing shows", async () => {
    const l = live();
    l.insert(3);
    expectOk(await l.repl.sync());
    l.clock.at += 5 * 60_000;
    l.insert(2);
    expectOk(await l.repl.sync());
    const lists = l.blobs.lists;
    const points = expectOk(await l.repl.points());
    expect(l.blobs.lists).toBe(lists);
    expect(points).toEqual(await fresh(l.blobs));
    expect(points.filter((p) => p.kind === "wal").length).toBeGreaterThan(0);
  });

  it("lists itself when the last sync shipped a segment without listing the replica", async () => {
    const l = live();
    l.insert(3);
    expectOk(await l.repl.sync());
    l.clock.at += 60_000;
    l.insert(2);
    const lists = l.blobs.lists;
    expect(expectOk(await l.repl.sync()).frames).toBeGreaterThan(0);
    expect(l.blobs.lists).toBe(lists);
    const points = expectOk(await l.repl.points());
    expect(l.blobs.lists).toBe(lists + 1);
    expect(points).toEqual(await fresh(l.blobs));
  });

  it("lists again once the instance wrote a snapshot after that listing, and then reuses the new listing", async () => {
    const l = live();
    l.insert(3);
    expectOk(await l.repl.sync());
    l.clock.at += 30_000;
    l.insert(2);
    expectOk(await l.repl.snapshot());
    const lists = l.blobs.lists;
    const points = expectOk(await l.repl.points());
    expect(l.blobs.lists).toBe(lists + 1);
    expect(points).toEqual(await fresh(l.blobs));
    expect(expectOk(await l.repl.points())).toEqual(points);
    expect(l.blobs.lists).toBe(lists + 2);
  });

  it("lists again once the listing is older than the reuse window", async () => {
    const l = live();
    l.insert(3);
    expectOk(await l.repl.sync());
    const lists = l.blobs.lists;
    l.clock.at += LISTING_REUSE_MS + 1;
    expectOk(await l.repl.points());
    expect(l.blobs.lists).toBe(lists + 1);
  });

  it("leaves out the generations the last sync pruned", async () => {
    const l = live();
    l.insert(3);
    expectOk(await l.repl.sync());
    for (let day = 0; day < 4; day++) {
      l.clock.at += 25 * 3600 * 1000;
      l.insert(1);
      expectOk(await l.repl.sync());
    }
    const lists = l.blobs.lists;
    const points = expectOk(await l.repl.points());
    expect(l.blobs.lists).toBe(lists);
    expect(points).toEqual(await fresh(l.blobs));
    expect(new Set(points.map((p) => p.generation)).size).toBeLessThan(5);
  });

  for (const prefix of ["", "site"]) {
    it(`notices its own writes with the prefix ${JSON.stringify(prefix)}, which ends in no slash`, async () => {
      const l = live(prefix);
      l.insert(3);
      expectOk(await l.repl.sync());
      const before = expectOk(await l.repl.points());
      l.clock.at += 30_000;
      expectOk(await l.repl.snapshot());
      const lists = l.blobs.lists;
      const after = expectOk(await l.repl.points());
      expect(l.blobs.lists).toBe(lists + 1);
      expect(after).toEqual(await fresh(l.blobs, prefix));
      expect(new Set(after.map((p) => p.generation)).size).toBe(new Set(before.map((p) => p.generation)).size + 1);
    });
  }
});
