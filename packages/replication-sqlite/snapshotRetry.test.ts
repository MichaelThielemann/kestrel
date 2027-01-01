import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, restoreFromBlobs } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const START = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const iso = (at: number): string => new Date(at).toISOString();

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

const timedOut = (what: string) =>
  err(storageFailure(`${what} got no answer`, Object.assign(new Error("timed out"), { name: "TimeoutError" })));
const denied = (what: string) =>
  err(
    storageFailure(
      `${what} was refused`,
      Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403, attempts: 1 } }),
    ),
  );

function site() {
  const dir = tempDir("kestrel-repl-retry-");
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const store = createFakeBlobstore();
  const fault: { snapshots: typeof timedOut | null; markers: boolean; everything: boolean } = {
    snapshots: null,
    markers: false,
    everything: false,
  };
  const attempts: number[] = [];
  const clock = { t: START };
  const blobs: Blobstore = {
    put: async (key, data, options) => {
      if (fault.everything || (fault.markers && key.endsWith("/abandoned.json"))) return timedOut("upload");
      if (!key.endsWith("/snapshot.db")) return store.put(key, data, options);
      attempts.push(clock.t);
      return fault.snapshots === null ? store.put(key, data, options) : fault.snapshots("upload");
    },
    get: store.get.bind(store),
    remove: store.remove.bind(store),
    list: async (prefix) => (fault.everything ? timedOut("listing") : store.list(prefix)),
    move: store.move.bind(store),
  };
  const start = () => {
    const repl = createReplicationSqlite(
      {
        file,
        prefix: "replica/",
        checkpointBytes: 1 << 30,
        checkpointSeconds: 30 * 86_400,
        snapshotSeconds: 86_400,
        retentionSeconds: 2 * 86_400,
        restoreOnStart: true,
      },
      blobs,
      () => clock.t,
      { checkIntervalMs: 3_600_000, logger: silentLogger },
    );
    let open = true;
    const close = (): void => {
      if (open) repl.close();
      open = false;
    };
    cleanups.push(close);
    return { ...repl, close };
  };
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => app.close(),
  );
  const save = (v: string): void => void app.prepare("INSERT OR REPLACE INTO t (id, v) VALUES (1, ?)").run(v);
  const restored = async (): Promise<string> => {
    const out = join(dir, "restored.db");
    rmSync(out, { force: true });
    expectOk(await restoreFromBlobs(store, "replica/", {}, out));
    const db = new DatabaseSync(out, { readOnly: true });
    try {
      return String(db.prepare("SELECT v FROM t WHERE id = 1").get()?.["v"]);
    } finally {
      db.close();
    }
  };
  const count = async (suffix: string): Promise<number> =>
    expectOk(await store.list("replica/")).filter((blob) => blob.key.endsWith(suffix)).length;
  return { start, save, restored, count, fault, attempts, clock };
}

async function dueSnapshotFails(how = timedOut) {
  const s = site();
  const repl = s.start();
  s.save("first");
  const { generation } = expectOk(await repl.sync());
  s.fault.snapshots = how;
  s.clock.t += DAY;
  s.attempts.length = 0;
  return { ...s, repl, generation };
}

const codes = (repl: { notes(): Array<{ code: string }> }): string[] => repl.notes().map((note) => note.code);

describe("replication/sqlite snapshot the store does not take", { timeout: 60_000 }, () => {
  it.each([
    ["answers late", timedOut],
    ["refuses", denied],
  ])(
    "is tried at growing intervals up to an hour while the store %s, and every change is shipped meanwhile",
    async (_, how) => {
      const s = await dueSnapshotFails(how);
      const failedAt = s.clock.t;
      for (let minute = 0; minute < 24 * 60; minute++) {
        s.save(`minute ${minute}`);
        expectErr(await s.repl.sync(), "TRANSIENT");
        expect((await s.repl.status()).lastSyncAt).toBe(s.clock.t);
        if (minute % 240 === 3) expect(await s.restored()).toBe(`minute ${minute}`);
        s.clock.t += MINUTE;
      }
      expect(s.attempts.slice(0, 9).map((at) => (at - failedAt) / MINUTE)).toEqual([0, 1, 3, 7, 15, 31, 63, 123, 183]);
      expect(s.attempts.length).toBeLessThan(30);
      expect(await s.count("/abandoned.json")).toBe(how === timedOut ? s.attempts.length : 0);
      expect(await s.restored()).toBe("minute 1439");

      s.fault.snapshots = null;
      s.clock.t += 60 * MINUTE;
      const next = expectOk(await s.repl.sync());
      expect(next.generation).not.toBe(s.generation);
      expect(s.repl.notes()).toEqual([]);
    },
  );

  it("is named with its cause, the fix and the time of the next attempt by every sync and by the health", async () => {
    const s = await dueSnapshotFails();
    expectErr(await s.repl.sync(), "TRANSIENT");
    s.clock.t += MINUTE;
    expectErr(await s.repl.sync(), "TRANSIENT");
    s.clock.t += MINUTE;
    const waiting = expectErr(await s.repl.sync(), "TRANSIENT");
    expect(s.attempts).toHaveLength(2);
    const next = START + DAY + 3 * MINUTE;
    expect(waiting.message).toBe(
      `replication/sqlite: the snapshot of the database could not be stored, 2 attempts since ${iso(START + DAY)}, the last one: upload got no answer: storage unreachable; the replica holds every change up to ${iso(START + DAY + 2 * MINUTE)}; the first sync after ${iso(next)} tries again, replication.snapshot at once`,
    );
    expect(waiting.hint).toMatch(
      /^check the endpoint and the network; the store has to take a file of \d+ bytes within the timeout of its client; do not restart the app while this stands, unless the fix needs it: a new process ships no change before its first snapshot is stored$/,
    );
    expect(waiting.details).toMatchObject({ reason: "storage-unreachable", nextAttemptAt: next });
    expect(s.repl.notes()).toEqual([
      {
        code: "snapshot-failed",
        text: `${waiting.message}. To fix it: ${waiting.hint ?? ""}`,
        since: START + DAY,
        reason: "storage-unreachable",
        attempts: 2,
        nextAttemptAt: next,
        shippedUntil: START + DAY + 2 * MINUTE,
      },
    ]);
    expect(s.repl.health()).toEqual({ ok: true, note: s.repl.notes()[0]?.text });
  });

  it("is taken by hand without waiting, which ends the pause once it succeeds and leaves its end where it was otherwise", async () => {
    const s = await dueSnapshotFails();
    for (const wait of [1, 2, 4]) {
      expectErr(await s.repl.sync(), "TRANSIENT");
      s.clock.t += wait * MINUTE;
    }
    expectErr(await s.repl.sync(), "TRANSIENT");
    expect(s.attempts).toHaveLength(4);
    const next = s.clock.t + 8 * MINUTE;
    for (let i = 0; i < 3; i++) {
      s.clock.t += MINUTE;
      expectErr(await s.repl.snapshot(), "TRANSIENT");
      expect(s.repl.notes()).toMatchObject([{ attempts: 5 + i, nextAttemptAt: next }]);
    }
    expect(s.attempts).toHaveLength(7);

    s.fault.snapshots = null;
    s.clock.t += MINUTE;
    const taken = expectOk(await s.repl.snapshot());
    expect(s.repl.notes()).toEqual([]);
    expect(expectOk(await s.repl.sync()).generation).toBe(taken.generation);
    s.fault.snapshots = timedOut;
    s.clock.t += DAY;
    expectErr(await s.repl.sync(), "TRANSIENT");
    expect(s.repl.notes()).toMatchObject([{ attempts: 1, nextAttemptAt: s.clock.t + MINUTE }]);
  });

  it("is not waited for after one by hand failed that no sync is due to repeat", async () => {
    const s = site();
    const repl = s.start();
    expectOk(await repl.sync());
    s.fault.snapshots = denied;
    s.clock.t += MINUTE;
    expectErr(await repl.snapshot(), "TRANSIENT");
    expect(repl.notes()).toEqual([]);
    expectOk(await repl.sync());
  });

  it("is taken by the first sync after a store that was away for hours is back, since those syncs sent none", async () => {
    const s = await dueSnapshotFails();
    s.fault.everything = true;
    for (let minute = 0; minute < 5 * 60; minute++) {
      if (minute % 2 === 0) s.save(`minute ${minute}`);
      expectErr(await s.repl.sync(), "TRANSIENT");
      s.clock.t += MINUTE;
    }
    expect(codes(s.repl)).toEqual(["sync-behind"]);
    s.fault.everything = false;
    s.fault.snapshots = null;
    expect(expectOk(await s.repl.sync()).generation).not.toBe(s.generation);
    expect(s.repl.notes()).toEqual([]);
    expect(await s.restored()).toBe("minute 298");
  });

  it("is taken by the first sync of the next process, which knows no pause", async () => {
    const s = await dueSnapshotFails();
    for (let i = 0; i < 8; i++) {
      expectErr(await s.repl.sync(), "TRANSIENT");
      s.clock.t += 30 * MINUTE;
    }
    s.repl.close();
    s.attempts.length = 0;
    const next = s.start();
    for (let i = 1; i <= 3; i++) {
      expectErr(await next.sync(), "TRANSIENT");
      expect(s.attempts).toHaveLength(i);
      expect(codes(next)).toEqual([]);
      s.clock.t += 1000;
    }
    s.fault.snapshots = null;
    expectOk(await next.sync());
  });

  it("is named without a claim about changes that wait until it is marked as given up", async () => {
    const s = await dueSnapshotFails();
    s.fault.markers = true;
    s.clock.t += MINUTE;
    const failed = expectErr(await s.repl.sync(), "TRANSIENT");
    expect(failed.message).toContain(`the replica holds every change up to ${iso(START)}; the first sync after`);
    s.clock.t += 2 * MINUTE;
    s.save("later");
    expect(expectErr(await s.repl.sync(), "TRANSIENT").message).toContain("still to be marked as given up");
    expect(s.attempts).toHaveLength(1);
    expect(s.repl.notes()).toMatchObject([{ code: "snapshot-failed", shippedUntil: START }]);
    s.fault.markers = false;
    s.fault.snapshots = null;
    expectOk(await s.repl.sync());
    expect(await s.restored()).toBe("later");
  });

  it("is not counted as tried while the disk of the database takes no write, and keeps its time", async () => {
    const s = await dueSnapshotFails();
    expectErr(await s.repl.sync(), "TRANSIENT");
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
    const original = StatementSync.prototype.get;
    const full = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
      this: StatementSync,
      ...args: Parameters<typeof original>
    ) {
      if (!this.sourceSQL.includes("wal_checkpoint")) return original.apply(this, args);
      throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
    });
    for (let i = 1; i <= 10; i++) {
      s.clock.t += MINUTE;
      s.save(`full ${i}`);
      expectErr(await s.repl.sync(), "TRANSIENT");
    }
    expect(s.attempts).toHaveLength(1);
    expect(s.repl.notes()).toMatchObject([
      { code: "snapshot-failed", attempts: 1, nextAttemptAt: START + DAY + MINUTE, shippedUntil: s.clock.t },
      { code: "write-back-failed" },
    ]);
    expect(await s.restored()).toBe("full 10");
    full.mockRestore();
    s.fault.snapshots = null;
    s.clock.t += MINUTE;
    expect(expectOk(await s.repl.sync()).generation).not.toBe(s.generation);
  });

  it("is tried at once when the clock was set back, instead of when it has caught up", async () => {
    const s = await dueSnapshotFails();
    for (let i = 0; i < 8; i++) {
      expectErr(await s.repl.sync(), "TRANSIENT");
      s.clock.t += 60 * MINUTE;
    }
    expectErr(await s.repl.sync(), "TRANSIENT");
    const tried = s.attempts.length;
    s.clock.t -= 3 * 60 * MINUTE;
    expectErr(await s.repl.sync(), "TRANSIENT");
    expect(s.attempts).toHaveLength(tried + 1);
  });
});
