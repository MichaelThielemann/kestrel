import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createReplicationSqlite, restoreFromBlobs, type Replication, type ReplicationOptions } from "./impl.ts";

const PREFIX = "replica/";
const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 1);

const open: Array<Replication | DatabaseSync> = [];
afterEach(() => {
  for (const item of open.splice(0).reverse()) item.close();
});

function sharedStore() {
  const blobs = new Map<string, Uint8Array>();
  const calls = { put: 0, get: 0, list: 0, remove: 0, move: 0 };
  let refused = "";
  const store: Blobstore = {
    async put(key, data) {
      calls.put += 1;
      if (refused !== "" && key.endsWith(refused)) return err(failure("TRANSIENT", "store answered 503 Slow Down"));
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    async get(key) {
      calls.get += 1;
      const blob = blobs.get(key);
      return ok(blob === undefined ? null : new Uint8Array(blob));
    },
    async remove(key) {
      calls.remove += 1;
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      calls.move += 1;
      const blob = blobs.get(from);
      if (blob) blobs.set(to, blob);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      calls.list += 1;
      return ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })));
    },
  };
  const refuse = (suffix: string): void => {
    refused = suffix;
  };
  return { store, blobs, calls, refuse };
}

type Shared = ReturnType<typeof sharedStore>;

function live(shared: Shared, clock: { at: number }, name: string, options: ReplicationOptions = {}) {
  const file = join(tempDir("kestrel-repl-writers-"), "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const lines: Array<{ level: string; message: string; data: unknown }> = [];
  const log = (level: string) => (message: string, data?: unknown) => void lines.push({ level, message, data });
  const logger: Logger = { ...silentLogger, info: log("info"), warn: log("warn"), error: log("error") };
  const repl = createReplicationSqlite({ file, prefix: PREFIX, checkpointBytes: 64 * 1024 * 1024, checkpointSeconds: 7 * 86_400, snapshotSeconds: 86_400, retentionSeconds: 172_800, restoreOnStart: false }, shared.store, () => clock.at, { checkIntervalMs: 60_000, logger, ...options });
  open.push(app, repl);
  const save = (): void => void app.prepare("INSERT INTO t (v) VALUES (?)").run(name);
  const sync = async (): Promise<string> => expectOk(await repl.sync()).generation;
  const syncUntil = async (minute: number): Promise<void> => {
    for (let at = clock.at + MINUTE; at <= START + minute * MINUTE; at += MINUTE) {
      clock.at = at;
      await sync();
    }
  };
  const warnings = () => lines.filter((line) => line.level === "warn");
  return { repl, save, sync, syncUntil, lines, warnings, notes: () => repl.notes() };
}

async function savedAfterRestore(shared: Shared): Promise<unknown[]> {
  const out = join(tempDir("kestrel-repl-writers-"), "restored.db");
  expectOk(await restoreFromBlobs(shared.store, PREFIX, {}, out));
  const db = new DatabaseSync(out, { readOnly: true });
  try {
    return db.prepare("SELECT v, count(*) AS n FROM t GROUP BY v").all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

const iso = (minute: number): string => new Date(START + minute * MINUTE).toISOString();
const aheadNote = (other: string, own: string, minute: number) => ({
  code: "other-writer",
  text: `replication/sqlite: another process writes to this replica: its generation ${other} (seen ${iso(minute)}) is newer than ${own} of this process, so a start on an empty disk does not bring back what only this process saved; stop the other process, then run replication.snapshot here`,
});
const aheadWarning = (other: string, own: string) => ({
  level: "warn",
  message: "replication/sqlite: another process writes to this replica and its generation is newer than the one of this process, so a start on an empty disk does not bring back what only this process saved",
  data: { key: `${PREFIX}gen/${other}/snapshot.db`, generation: other, ownGeneration: own, hint: "stop the other process, then run replication.snapshot in this one" },
});

async function overtaken(shared: Shared, clock: { at: number }) {
  const app = live(shared, clock, "app");
  app.save();
  const own = await app.sync();
  clock.at = START + MINUTE / 2;
  const copy = live(shared, clock, "copy");
  copy.save();
  const other = await copy.sync();
  clock.at = START;
  return { app, own, copy, other };
}

describe("replication/sqlite beside a newer generation of another process", () => {
  it("names both generations, what a start would lose and what to do, in the note and in one warning", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, other } = await overtaken(shared, clock);
    await app.syncUntil(4);
    expect(app.notes()).toEqual([]);

    await app.syncUntil(20);
    expect(app.notes()).toEqual([aheadNote(other, own, 5)]);
    expect(app.repl.health()).toEqual({ ok: true, note: aheadNote(other, own, 5).text });
    expect(app.warnings()).toEqual([aheadWarning(other, own)]);
    expect(await savedAfterRestore(shared)).toEqual([{ v: "copy", n: 1 }]);
  });

  it("is reported although the last changes of the process before it were noted earlier", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const previous = live(shared, clock, "previous");
    previous.save();
    const restoredFrom = await previous.sync();
    const app = live(shared, clock, "app", { listedBefore: { keys: [...shared.blobs.keys()], at: START } });
    app.save();
    clock.at = START + MINUTE / 2;
    previous.save();
    expectOk(await previous.repl.seal());
    clock.at = START + MINUTE;
    const own = await app.sync();
    const late = [...shared.blobs.keys()].find((key) => key.startsWith(`${PREFIX}gen/${restoredFrom}/wal/`) && key.endsWith(".wal")) ?? "";
    const lateNote = { code: "other-writer", text: `replication/sqlite: another process writes to this replica (${late}, seen ${iso(1)}); what only that process saved is not in this database; stop it if it still runs` };
    expect(app.notes()).toEqual([lateNote]);
    expect(app.warnings()).toEqual([
      {
        level: "warn",
        message: "replication/sqlite: another process writes to this replica; what only that process saved is not in this database",
        data: { key: late, generation: restoredFrom, hint: "stop the other process if it still runs; only one process may write to a prefix" },
      },
    ]);

    await app.syncUntil(10);
    const copy = live(shared, clock, "copy");
    copy.save();
    const other = await copy.sync();
    await app.syncUntil(16);
    expect(app.notes()).toEqual([aheadNote(other, own, 11)]);
    expect(app.warnings().slice(1)).toEqual([aheadWarning(other, own)]);

    clock.at += 1000;
    expectOk(await app.repl.snapshot());
    expect(app.notes()).toEqual([lateNote]);
  });

  it("is no longer noted once a snapshot of this process is the newest, which a start then restores, also when a listing shows an older segment late", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, other, copy } = await overtaken(shared, clock);
    clock.at = START + MINUTE / 2;
    expectOk(await copy.repl.seal());
    clock.at = START;
    await app.syncUntil(6);
    expect(app.notes()).toHaveLength(1);

    const { generation } = expectOk(await app.repl.snapshot());
    expect(app.notes()).toEqual([]);
    expect(app.repl.health()).toEqual({ ok: true });
    expect(app.lines.at(-1)).toEqual({ level: "info", message: "replication/sqlite: the newest generation of the replica is from this process again", data: { generation, otherGeneration: other } });
    expect(await savedAfterRestore(shared)).toEqual([{ v: "app", n: 1 }]);

    const shippedBefore = iso(2).replace(/[-:]/g, "").replace(".000Z", "Z");
    shared.blobs.set(`${PREFIX}gen/${other}/wal/000001-000009-${shippedBefore}.wal`, new Uint8Array([1]));
    await app.syncUntil(30);
    expect(app.notes()).toEqual([]);
    expect(app.warnings()).toHaveLength(1);
  });

  it("stays noted while the snapshot of this process cannot be written", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, other } = await overtaken(shared, clock);
    await app.syncUntil(5);
    shared.refuse("/snapshot.db");
    clock.at += 1000;
    expectErr(await app.repl.snapshot(), "TRANSIENT");
    expect(app.notes()).toEqual([aheadNote(other, own, 5)]);
  });

  it("is noted again when the other process goes on writing after the snapshot of this one", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, other } = await overtaken(shared, clock);
    await app.syncUntil(6);
    expectOk(await app.repl.snapshot());
    expect(app.notes()).toEqual([]);

    clock.at += 1000;
    copy.save();
    await copy.sync();
    await app.syncUntil(12);
    expect(app.notes()).toEqual([{ code: "other-writer", text: expect.stringContaining(`another process writes to this replica (${PREFIX}gen/${other}/wal/`) as unknown }]);
    expect(app.warnings()).toHaveLength(2);
    expect(await savedAfterRestore(shared)).toEqual([{ v: "app", n: 1 }]);
  });

  it("warns once per newer generation and notes the newest", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, copy, other } = await overtaken(shared, clock);
    await app.syncUntil(7);
    const { generation: later } = expectOk(await copy.repl.snapshot());
    await app.syncUntil(30);
    expect(app.warnings()).toEqual([aheadWarning(other, own), aheadWarning(later, own)]);
    expect(app.notes()).toEqual([aheadNote(later, own, 10)]);

    clock.at += 1000;
    expectOk(await app.repl.snapshot());
    await app.syncUntil(60);
    expect(app.notes()).toEqual([]);
  });

  it("is no longer noted after it was removed from the store", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, other } = await overtaken(shared, clock);
    await app.syncUntil(5);
    for (const key of [...shared.blobs.keys()]) if (key.startsWith(`${PREFIX}gen/${other}/`)) shared.blobs.delete(key);
    await app.syncUntil(10);
    expect(app.notes()).toEqual([]);
    expect(app.lines.at(-1)).toMatchObject({ level: "info", data: { generation: own, otherGeneration: other } });
  });

  it("is not blamed on a generation that a tool placed on top of it, which the next start is meant to restore", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, other } = await overtaken(shared, clock);
    const placed = `${PREFIX}gen/20260101T010000Z`;
    shared.blobs.set(`${placed}/snapshot.db`, new Uint8Array([1]));
    shared.blobs.set(`${placed}/origin.json`, new TextEncoder().encode("{}"));
    await app.syncUntil(10);
    expect(app.notes()).toEqual([{ code: "other-writer", text: expect.stringContaining(`(${PREFIX}gen/${other}/snapshot.db, seen`) as unknown }]);
    expect(app.notes()[0]?.text).not.toContain("replication.snapshot");
  });

  it("costs no call to the store that a sync beside no other process does not make", async () => {
    const callsOfAnHour = async (beside: boolean): Promise<Shared["calls"]> => {
      const shared = sharedStore();
      const clock = { at: START };
      const app = beside ? (await overtaken(shared, clock)).app : live(shared, clock, "app");
      if (!beside) {
        app.save();
        await app.sync();
      }
      await app.sync();
      Object.assign(shared.calls, { put: 0, get: 0, list: 0, remove: 0, move: 0 });
      await app.syncUntil(60);
      expect(app.notes()).toHaveLength(beside ? 1 : 0);
      return shared.calls;
    };
    expect(await callsOfAnHour(false)).toEqual({ put: 0, get: 0, list: 12, remove: 0, move: 0 });
    expect(await callsOfAnHour(true)).toEqual({ put: 0, get: 0, list: 12, remove: 0, move: 0 });
  });
});
