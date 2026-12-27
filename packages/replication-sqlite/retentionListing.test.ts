import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, restoreFromBlobs, type Replication } from "./impl.ts";
import { tempDir as makeTempDir } from "../../test-fixtures/tempDir.ts";

const PREFIX = "replica/";
const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 1);

function countingBlobs(): Blobstore & { blobs: Map<string, Uint8Array>; lists: number; failNextList: () => void } {
  const blobs = new Map<string, Uint8Array>();
  let failing = false;
  const self = {
    blobs,
    lists: 0,
    failNextList: () => {
      failing = true;
    },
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
    async move(from: string, to: string) {
      const blob = blobs.get(from);
      if (blob) blobs.set(to, blob);
      blobs.delete(from);
      return ok();
    },
    async list(prefix: string) {
      self.lists += 1;
      if (failing) {
        failing = false;
        return err(failure("TRANSIENT", "store answered 503 Slow Down"));
      }
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
  return self;
}

const dirs: string[] = [];
const open: Array<Replication | DatabaseSync> = [];
afterEach(() => {
  for (const item of open.splice(0).reverse()) item.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = makeTempDir("kestrel-repl-retention-listing-");
  dirs.push(dir);
  return dir;
}

function live(
  blobs: Blobstore,
  clock: { at: number },
  timing: { snapshotSeconds: number; retentionSeconds: number } = {
    snapshotSeconds: 86_400,
    retentionSeconds: 172_800,
  },
) {
  const file = join(tempDir(), "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const repl = createReplicationSqlite(
    {
      file,
      prefix: PREFIX,
      checkpointBytes: 64 * 1024 * 1024,
      checkpointSeconds: 3600,
      restoreOnStart: false,
      ...timing,
    },
    blobs,
    () => clock.at,
    { checkIntervalMs: 60_000 },
  );
  open.push(app, repl);
  const insert = (): void => void app.prepare("INSERT INTO t (v) VALUES ('row')").run();
  return { repl, insert };
}

const generations = (blobs: { blobs: Map<string, Uint8Array> }): string[] =>
  [...blobs.blobs.keys()]
    .filter((key) => key.endsWith("/snapshot.db"))
    .map((key) => key.slice(`${PREFIX}gen/`.length, -"/snapshot.db".length))
    .sort();

const stampOf = (minute: number): string =>
  new Date(START + minute * MINUTE)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

describe("replication/sqlite listing of the replica by syncs", () => {
  it("lists the replica at the first sync and then once every five minutes over an idle hour of syncs a minute apart", async () => {
    const blobs = countingBlobs();
    const clock = { at: START };
    const { repl, insert } = live(blobs, clock);
    insert();
    expectOk(await repl.sync());
    const listedAt: number[] = [];
    const pruned: number[] = [];
    for (let minute = 1; minute <= 60; minute++) {
      clock.at = START + minute * MINUTE;
      const before = blobs.lists;
      pruned.push(expectOk(await repl.sync()).pruned);
      if (blobs.lists > before) listedAt.push(minute);
      expect(blobs.lists - before).toBeLessThanOrEqual(1);
    }
    expect(listedAt).toEqual([5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
    expect(pruned.every((n) => n === 0)).toBe(true);
  });

  it("lists again at the next sync after a failed listing, which fails its sync, and counts five minutes from the listing that succeeded", async () => {
    const blobs = countingBlobs();
    const clock = { at: START };
    const { repl, insert } = live(blobs, clock);
    insert();
    expectOk(await repl.sync());
    const listedAt: number[] = [];
    for (let minute = 1; minute <= 12; minute++) {
      clock.at = START + minute * MINUTE;
      const before = blobs.lists;
      if (minute === 5) {
        blobs.failNextList();
        expectErr(await repl.sync(), "TRANSIENT");
      } else expectOk(await repl.sync());
      if (blobs.lists > before) listedAt.push(minute);
    }
    expect(listedAt).toEqual([5, 6, 11]);
  });

  it("removes the same generations and keeps the same restore points as a listing at every sync would, over five hours of hourly snapshots", async () => {
    const blobs = countingBlobs();
    const clock = { at: START };
    const { repl, insert } = live(blobs, clock, { snapshotSeconds: 3600, retentionSeconds: 7200 });
    const prunedAt: number[] = [];
    for (let minute = 0; minute <= 300; minute++) {
      clock.at = START + minute * MINUTE;
      insert();
      if (expectOk(await repl.sync()).pruned > 0) prunedAt.push(minute);
    }
    expect(prunedAt.every((minute) => minute % 5 === 0)).toBe(true);
    expect(prunedAt.length).toBeGreaterThan(0);
    expect(generations(blobs).map((generation) => generation.slice(0, 16))).toEqual([
      stampOf(120),
      stampOf(180),
      stampOf(240),
      stampOf(300),
    ]);

    const rowsAt = (out: string): number => {
      const db = new DatabaseSync(out, { readOnly: true });
      try {
        return boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n;
      } finally {
        db.close();
      }
    };
    const dir = tempDir();
    expectOk(await restoreFromBlobs(blobs, PREFIX, { at: START + 200 * MINUTE + 30_000 }, join(dir, "at-200.db")));
    expect(rowsAt(join(dir, "at-200.db"))).toBe(201);
    expectOk(await restoreFromBlobs(blobs, PREFIX, { at: START + 179 * MINUTE }, join(dir, "at-179.db")));
    expect(rowsAt(join(dir, "at-179.db"))).toBe(180);
    expectErr(await restoreFromBlobs(blobs, PREFIX, { at: START + 119 * MINUTE }, join(dir, "at-119.db")), "NOT_FOUND");
  });

  it("reports another process writing into the replica at the first sync five minutes after the last listing", async () => {
    const blobs = countingBlobs();
    const clock = { at: START };
    const first = live(blobs, clock);
    first.insert();
    expectOk(await first.repl.sync());
    clock.at = START + 30_000;
    const second = live(blobs, clock);
    second.insert();
    expectOk(await second.repl.sync());
    let reportedAt: number | null = null;
    for (let minute = 1; minute <= 10 && reportedAt === null; minute++) {
      clock.at = START + minute * MINUTE;
      expectOk(await first.repl.sync());
      if (JSON.stringify(first.repl.health()).includes("another process writes to this replica")) reportedAt = minute;
    }
    expect(reportedAt).toBe(5);
  });
});
