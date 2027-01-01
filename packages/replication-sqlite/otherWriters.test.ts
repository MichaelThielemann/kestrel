import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  createReplicationSqlite,
  restoreFromBlobs,
  snapshotTime,
  type Replication,
  type ReplicationOptions,
} from "./impl.ts";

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
  const written: string[] = [];
  let refused = "";
  let cause: Error | undefined;
  const hooks: { afterList: () => void; beforeGet: () => Promise<void>; unreadable: string } = {
    afterList: () => {},
    beforeGet: async () => {},
    unreadable: "",
  };
  const store: Blobstore = {
    async put(key, data) {
      calls.put += 1;
      if (refused !== "" && key.endsWith(refused))
        return err(failure("TRANSIENT", "the store refused the upload", { cause }));
      blobs.set(key, new Uint8Array(data));
      written.push(key);
      return ok();
    },
    async get(key) {
      calls.get += 1;
      await hooks.beforeGet();
      if (hooks.unreadable !== "" && key.endsWith(hooks.unreadable))
        return err(failure("TRANSIENT", "store answered 503 Slow Down"));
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
      const listed = [...blobs]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, data]) => ({ key, size: data.byteLength }));
      hooks.afterList();
      return ok(listed);
    },
  };
  const refuse = (suffix: string, why?: Error): void => {
    refused = suffix;
    cause = why;
  };
  const generations = (): string[] =>
    [...blobs.keys()].flatMap((key) => /gen\/([^/]+)\/snapshot\.db$/.exec(key)?.[1] ?? []).sort();
  return { store, blobs, calls, written, hooks, refuse, generations };
}

type Shared = ReturnType<typeof sharedStore>;

function live(
  shared: Shared,
  clock: { at: number },
  name: string,
  options: ReplicationOptions = {},
  snapshotSeconds = 86_400,
) {
  const file = join(tempDir("kestrel-repl-writers-"), "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const lines: Array<{ level: string; message: string; data: unknown }> = [];
  const log = (level: string) => (message: string, data?: unknown) => void lines.push({ level, message, data });
  const logger: Logger = { ...silentLogger, info: log("info"), warn: log("warn"), error: log("error") };
  const repl = createReplicationSqlite(
    {
      file,
      prefix: PREFIX,
      checkpointBytes: 64 * 1024 * 1024,
      checkpointSeconds: 7 * 86_400,
      snapshotSeconds,
      retentionSeconds: 172_800,
      restoreOnStart: false,
    },
    shared.store,
    () => clock.at,
    { checkIntervalMs: 60_000, logger, ...options },
  );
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

async function savedAfterRestore(shared: Shared, generation?: string): Promise<unknown[]> {
  const out = join(tempDir("kestrel-repl-writers-"), "restored.db");
  expectOk(await restoreFromBlobs(shared.store, PREFIX, generation === undefined ? {} : { generation }, out));
  const db = new DatabaseSync(out, { readOnly: true });
  try {
    return db
      .prepare("SELECT v, count(*) AS n FROM t GROUP BY v")
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

const iso = (minute: number): string => new Date(START + minute * MINUTE).toISOString();
const savedSince = (generation: string): string => new Date(snapshotTime(generation)).toISOString();
const afterwards = (other: string, minute: number): string =>
  `a start then restores the data of this process, and ${other} stays at least until ${iso(minute + 2 * 1440)}, restorable by its name`;
const STOP_IT = "stop the other process, then run replication.snapshot in this one: ";
const aheadNote = (other: string, own: string, minute: number, fix = `${STOP_IT}${afterwards(other, minute)}`) => ({
  code: "other-writer",
  text: `replication/sqlite: another process writes to this replica: its generation ${other} (seen ${iso(minute)}) is newer than ${own} of this process, so a start on an empty disk restores ${other}, without what only this process saved, at least everything since ${savedSince(other)}; ${fix}`,
});
const aheadWarning = (other: string, own: string, minute: number) => ({
  level: "warn",
  message:
    "replication/sqlite: another process writes to this replica and its generation is newer than the one of this process, so a start on an empty disk does not bring back what only this process saved",
  data: {
    key: `${PREFIX}gen/${other}/snapshot.db`,
    generation: other,
    ownGeneration: own,
    savedSince: savedSince(other),
    hint: `${STOP_IT}${afterwards(other, minute)}`,
  },
});

const EITHER = "than the one this process had then, so either process can be the one that is to go on";
const keepOne = (other: string, own: string): string =>
  `keep only the process that is to go on: if that is the other one, stop this process and take no snapshot in it, since a start restores the newest one; if it is this one, stop the other process, then run replication.snapshot in this one; what the stopped process saved stays in its generation, restorable by its name while it is kept: ${own} of this process, ${other} of the other one`;
const originIn = (generation: string, minute: number): string =>
  `a listing showed origin.json, which marks a placed restore, in generation ${generation} (seen ${iso(minute)}), newer ${EITHER}`;
const placedNote = (other: string, own: string, minute: number, origin = originIn(other, minute)) => ({
  code: "restore-elsewhere",
  text: `replication/sqlite: another process writes to this replica: its generation ${other} (seen ${iso(minute)}) is newer than ${own} of this process, so a start on an empty disk restores ${other}, without what only this process saved, at least everything since ${savedSince(other)}; ${origin}; ${keepOne(other, own)}`,
});
const placedWarning = (other: string, own: string, originGeneration = other) => ({
  level: "warn",
  message: `replication/sqlite: another process writes to this replica and its generation is newer than the one of this process, so a start on an empty disk does not bring back what only this process saved; a listing showed origin.json, which marks a placed restore, in a generation newer ${EITHER}`,
  data: {
    key: `${PREFIX}gen/${other}/snapshot.db`,
    generation: other,
    ownGeneration: own,
    savedSince: savedSince(other),
    originGeneration,
    hint: keepOne(other, own),
  },
});

async function overtaken(shared: Shared, clock: { at: number }, snapshotSeconds?: number) {
  const app = live(shared, clock, "app", {}, snapshotSeconds);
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
    expect(app.warnings()).toEqual([aheadWarning(other, own, 5)]);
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
    const late =
      [...shared.blobs.keys()].find(
        (key) => key.startsWith(`${PREFIX}gen/${restoredFrom}/wal/`) && key.endsWith(".wal"),
      ) ?? "";
    const lateNote = {
      code: "other-writer",
      text: `replication/sqlite: another process writes to this replica (${late}, seen ${iso(1)}); what only that process saved is not in this database; stop it if it still runs`,
    };
    expect(app.notes()).toEqual([lateNote]);
    expect(app.warnings()).toEqual([
      {
        level: "warn",
        message:
          "replication/sqlite: another process writes to this replica; what only that process saved is not in this database",
        data: {
          key: late,
          generation: restoredFrom,
          hint: "stop the other process if it still runs; only one process may write to a prefix",
        },
      },
    ]);

    await app.syncUntil(10);
    const copy = live(shared, clock, "copy");
    copy.save();
    const other = await copy.sync();
    await app.syncUntil(16);
    expect(app.notes()).toEqual([aheadNote(other, own, 11)]);
    expect(app.warnings().slice(1)).toEqual([aheadWarning(other, own, 11)]);

    clock.at += 1000;
    expectOk(await app.repl.snapshot());
    expect(app.notes()).toEqual([lateNote]);
  });

  it("is no longer noted once a snapshot of this process is the newest, which a start then restores, also when a listing shows an older segment late", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, other } = await overtaken(shared, clock);
    await app.syncUntil(6);
    expect(app.notes()).toHaveLength(1);

    const { generation } = expectOk(await app.repl.snapshot());
    expect(app.notes()).toEqual([]);
    expect(app.repl.health()).toEqual({ ok: true });
    expect(app.lines.at(-1)).toEqual({
      level: "info",
      message: "replication/sqlite: the newest generation of the replica is from this process again",
      data: { generation, otherGeneration: other },
    });
    expect([...shared.blobs.keys()].filter((key) => key.endsWith("/supersedes.json"))).toEqual([]);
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
    expect(app.notes()).toEqual([expect.objectContaining({ code: "snapshot-failed" }), aheadNote(other, own, 5)]);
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
    expect(app.notes()).toEqual([
      {
        code: "other-writer",
        text: expect.stringContaining(`another process writes to this replica (${PREFIX}gen/${other}/wal/`) as unknown,
      },
    ]);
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
    expect(app.warnings()).toEqual([aheadWarning(other, own, 5), aheadWarning(later, own, 10)]);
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
    expect(app.notes()).toEqual([
      { code: "other-writer", text: expect.stringContaining(`(${PREFIX}gen/${other}/snapshot.db, seen`) as unknown },
    ]);
    expect(app.notes()[0]?.text).not.toContain("replication.snapshot");
  });

  it("has the code and the fix of a placed restore as soon as a listing shows its origin.json, and says so in a warning of its own", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, other } = await overtaken(shared, clock);
    await app.syncUntil(6);
    expect(app.notes()).toEqual([aheadNote(other, own, 5)]);
    shared.blobs.set(`${PREFIX}gen/${other}/origin.json`, new TextEncoder().encode("{}"));
    await app.syncUntil(30);
    const note = placedNote(other, own, 5, originIn(other, 10));
    expect(app.notes()).toEqual([note]);
    expect(app.repl.health()).toEqual({ ok: true, note: note.text });
    expect(app.warnings()).toEqual([aheadWarning(other, own, 5), placedWarning(other, own)]);
  });

  it("keeps the code of a placed restore, and warns once, when only every other listing shows origin.json", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, other } = await overtaken(shared, clock);
    const origin = `${PREFIX}gen/${other}/origin.json`;
    shared.blobs.set(origin, new TextEncoder().encode("{}"));
    shared.hooks.afterList = () => {
      if (!shared.blobs.delete(origin)) shared.blobs.set(origin, new TextEncoder().encode("{}"));
    };
    for (let minute = 5; minute <= 120; minute += 5) {
      await app.syncUntil(minute);
      expect(app.notes()).toEqual([placedNote(other, own, 5)]);
    }
    expect(app.warnings()).toEqual([placedWarning(other, own)]);
  });

  it("keeps the code of a placed restore after a snapshot of this process, for what the other process writes from then on", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, other } = await overtaken(shared, clock);
    shared.blobs.set(`${PREFIX}gen/${other}/origin.json`, new TextEncoder().encode("{}"));
    await app.syncUntil(6);
    const { generation: own } = expectOk(await app.repl.snapshot());
    expect(app.notes()).toEqual([]);

    clock.at += MINUTE;
    copy.save();
    await copy.sync();
    await app.syncUntil(12);
    const segment =
      [...shared.blobs.keys()]
        .filter((key) => key.startsWith(`${PREFIX}gen/${other}/wal/`) && key.endsWith(".wal"))
        .sort()
        .at(-1) ?? "";
    const fix =
      "keep only the process that is to go on: if that is the other one, stop this process, then run replication.snapshot in that one, since a start restores the newest one; if it is this one, stop the other process if it still runs; what the stopped process saved stays in its newest generation, restorable by its name while it is kept";
    expect(app.notes()).toEqual([
      {
        code: "restore-elsewhere",
        text: `replication/sqlite: another process writes to this replica (${segment}, seen ${iso(10)}); what only that process saved is not in this database; ${originIn(other, 5)}; ${fix}`,
      },
    ]);
    expect(app.warnings().slice(1)).toEqual([
      {
        level: "warn",
        message: `replication/sqlite: another process writes to this replica; what only that process saved is not in this database; a listing showed origin.json, which marks a placed restore, in a generation newer ${EITHER}`,
        data: { key: segment, generation: other, originGeneration: other, hint: fix },
      },
    ]);

    const { generation: later } = expectOk(await copy.repl.snapshot());
    await app.syncUntil(20);
    expect(app.notes()).toEqual([placedNote(later, own, 15, originIn(other, 5))]);
    expect(app.warnings().slice(2)).toEqual([placedWarning(later, own, other)]);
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

describe("replication/sqlite snapshot over the sealed generation of another process", () => {
  const ended = async (process: ReturnType<typeof live>): Promise<void> => {
    expectOk(await process.repl.seal());
    process.repl.close();
    open.splice(open.indexOf(process.repl), 1);
  };
  const file = (generation: string, name: string): string => `${PREFIX}gen/${generation}/${name}`;
  const WAIT =
    "run replication.snapshot in this process, or wait: the other process has ended, and this one writes the snapshot itself when its next listing, five minutes after the one that showed the end, still shows ";

  it("is written by the second listing that shows it, names the other one in supersedes.json and in a warning, and ends the note", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, copy, other } = await overtaken(shared, clock);
    clock.at = START + MINUTE / 2 + 1000;
    await ended(copy);
    const sealedAt = clock.at;
    clock.at = START;
    await app.syncUntil(9);
    expect(app.notes()).toEqual([aheadNote(other, own, 5, `${WAIT}${other} as the newest; ${afterwards(other, 5)}`)]);
    expect(shared.generations()).toEqual([own, other]);

    Object.assign(shared.calls, { put: 0, get: 0, list: 0, remove: 0, move: 0 });
    shared.written.length = 0;
    await app.syncUntil(10);
    const generation = shared.generations().at(-1) ?? "";
    expect(shared.generations()).toEqual([own, other, generation]);
    expect(shared.calls).toEqual({ put: 3, get: 1, list: 2, remove: 0, move: 0 });
    expect(shared.written).toEqual(
      ["supersedes.json", "snapshot.db.sha256", "snapshot.db"].map((name) => file(generation, name)),
    );
    expect(JSON.parse(new TextDecoder().decode(shared.blobs.get(file(generation, "supersedes.json"))))).toEqual({
      generation: other,
      sealedAt,
    });
    expect(app.notes()).toEqual([]);
    expect(app.warnings().slice(1)).toEqual([
      {
        level: "warn",
        message:
          "replication/sqlite: wrote a snapshot over the newer generation of another process with the configuration of this site, which had ended; a start on an empty disk restores the data of this process again, and what only the ended process saved is not in it",
        data: {
          generation,
          otherGeneration: other,
          endedAt: new Date(sealedAt).toISOString(),
          keptUntil: iso(10 + 2 * 1440),
          hint: `if ${other} holds the wanted data, restore it by its name while it is kept: kestrel restore --generation ${other} of kestrel-ops`,
        },
      },
    ]);
    expect(await savedAfterRestore(shared)).toEqual([{ v: "app", n: 1 }]);
    expect(await savedAfterRestore(shared, other)).toEqual([{ v: "copy", n: 1 }]);

    await app.syncUntil(120);
    expect(shared.generations()).toEqual([own, other, generation]);
    expect(app.warnings()).toHaveLength(2);
  });

  const traceOf = (shared: Shared, generation: string): unknown => {
    const data = shared.blobs.get(file(generation, "supersedes.json"));
    return data === undefined ? undefined : JSON.parse(new TextDecoder().decode(data));
  };

  it.each([300, 600])(
    "leaves the same trace when a snapshot of its own is due every %i seconds and comes first",
    async (snapshotSeconds) => {
      const shared = sharedStore();
      const clock = { at: START };
      const { app, copy, other } = await overtaken(shared, clock, snapshotSeconds);
      clock.at = START + MINUTE / 2;
      await ended(copy);
      const sealedAt = clock.at;
      clock.at = START;
      await app.syncUntil(21);
      const later = shared.generations().filter((generation) => generation > other);
      expect(later.length).toBeGreaterThanOrEqual(2);
      expect(later.map((generation) => traceOf(shared, generation))).toEqual(
        later.map(() => ({ generation: other, sealedAt })),
      );
      expect(app.warnings().at(-1)).toMatchObject({
        message: expect.stringContaining("wrote a snapshot over the newer generation") as unknown,
        data: { otherGeneration: other, endedAt: new Date(sealedAt).toISOString() },
      });
      expect(app.notes()).toEqual([]);
    },
  );

  it.each([
    ["when the seal can be read", "", START + MINUTE / 2],
    ["without its time when the seal cannot be read", "/sealed.json", null],
  ])("leaves the same trace when replication.snapshot is called first, %s", async (_case, unreadable, sealedAt) => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, other } = await overtaken(shared, clock);
    clock.at = START + MINUTE / 2;
    await ended(copy);
    clock.at = START;
    await app.syncUntil(2);
    shared.hooks.unreadable = unreadable;
    const { generation } = expectOk(await app.repl.snapshot());
    expect(traceOf(shared, generation)).toEqual({ generation: other, sealedAt });
    expect(app.warnings().at(-1)?.data).toMatchObject({
      generation,
      otherGeneration: other,
      endedAt: sealedAt === null ? null : new Date(sealedAt).toISOString(),
    });
  });

  it.each([
    ["replication.snapshot", 2, (app: ReturnType<typeof live>) => app.repl.snapshot()],
    ["the sync", 9, (app: ReturnType<typeof live>) => app.repl.sync()],
  ])(
    "does not keep a stop waiting for a seal that %s reads and the store does not answer",
    async (_case, minute, read) => {
      const shared = sharedStore();
      const clock = { at: START };
      const { app, copy, other } = await overtaken(shared, clock);
      await ended(copy);
      await app.syncUntil(minute);
      clock.at += MINUTE;
      let asked = (): void => {};
      const reading = new Promise<void>((resolve) => {
        asked = resolve;
      });
      shared.hooks.beforeGet = () => {
        asked();
        return new Promise<void>(() => {});
      };
      const answer = read(app);
      await reading;
      app.repl.quiesce();
      await answer;
      expect(shared.generations().at(-1)).toBe(other);
    },
  );

  const addedAfterNextListing = (shared: Shared, generation: string, marker: string): void => {
    shared.hooks.afterList = () => {
      shared.hooks.afterList = () => {};
      for (const name of ["snapshot.db", marker])
        shared.blobs.set(file(generation, name), new TextEncoder().encode("{}"));
    };
  };

  it("gives way to a restore that is placed after the listing that called for it", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, own, other } = await overtaken(shared, clock);
    await ended(copy);
    await app.syncUntil(9);
    const placed = "20260101T001000Z";
    addedAfterNextListing(shared, placed, "origin.json");
    await app.syncUntil(30);
    expect(shared.generations()).toEqual([own, other, placed]);
  });

  it("waits five more minutes for a sealed generation that comes after the listing that called for it, and names that one", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, own, other } = await overtaken(shared, clock);
    await ended(copy);
    await app.syncUntil(9);
    const later = `20260101T001000Z-${(START + 10 * MINUTE).toString(16).padStart(12, "0").repeat(2)}00000000000000000000`;
    addedAfterNextListing(shared, later, "sealed.json");
    await app.syncUntil(14);
    expect(shared.generations()).toEqual([own, other, later]);
    await app.syncUntil(15);
    expect(shared.generations()).toHaveLength(4);
    expect(traceOf(shared, shared.generations().at(-1) ?? "")).toEqual({ generation: later, sealedAt: null });
  });

  it("waits for the end of a process that goes on", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy } = await overtaken(shared, clock);
    await app.syncUntil(22);
    expect(shared.generations()).toHaveLength(2);
    await ended(copy);
    await app.syncUntil(29);
    expect(shared.generations()).toHaveLength(2);
    await app.syncUntil(30);
    expect(shared.generations()).toHaveLength(3);
    expect(app.notes()).toEqual([]);
  });

  it("is never written by either of two processes that both go on, over almost a day", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy } = await overtaken(shared, clock);
    for (let minute = 1; minute < 1430; minute++) {
      clock.at = START + minute * MINUTE;
      if (minute % 90 === 0) app.save();
      if (minute % 70 === 0) copy.save();
      await app.sync();
      await copy.sync();
    }
    expect(shared.generations()).toHaveLength(2);
    expect(app.notes()).toHaveLength(1);
    expect(copy.notes()).toHaveLength(1);
  }, 60_000);

  it("is not written while sealed generations of another process follow each other faster than the listings", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const app = live(shared, clock, "app");
    app.save();
    const own = await app.sync();
    for (let minute = 1; minute <= 30; minute++) {
      if (minute % 3 === 1) {
        const restarting = live(shared, clock, "restarting");
        restarting.save();
        await restarting.sync();
        await ended(restarting);
      }
      clock.at = START + minute * MINUTE;
      await app.sync();
    }
    expect(shared.generations().filter((generation) => shared.blobs.has(file(generation, "supersedes.json")))).toEqual(
      [],
    );
    expect(shared.generations()[0]).toBe(own);
    expect(app.notes()).toHaveLength(1);
  });

  it.each([
    ["the sealed generation carries a copy of origin.json", (other: string) => [file(other, "origin.json")]],
    [
      "a generation placed below it carries origin.json",
      () => [file("20260101T000010Z", "origin.json"), file("20260101T000010Z", "snapshot.db")],
    ],
  ])("is not written when %s, since a restore was placed on purpose", async (_case, placed) => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, copy, other } = await overtaken(shared, clock);
    for (const key of placed(other)) shared.blobs.set(key, new TextEncoder().encode("{}"));
    await ended(copy);
    await app.syncUntil(60);
    expect(shared.generations().at(-1)).toBe(other);
    const [origin = ""] = placed(other).map((key) => key.split("/")[2]);
    expect(app.notes()).toEqual([placedNote(other, own, 5, originIn(origin, 5))]);
    expect(app.warnings()).toEqual([placedWarning(other, own, origin)]);
  });

  it("goes by the current listing alone for a placed restore, and the note says that this process writes it", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, own, copy, other } = await overtaken(shared, clock);
    shared.blobs.set(file(other, "origin.json"), new TextEncoder().encode("{}"));
    await app.syncUntil(6);
    await ended(copy);
    await app.syncUntil(11);
    expect(app.notes()).toEqual([placedNote(other, own, 5)]);
    shared.blobs.delete(file(other, "origin.json"));
    shared.refuse("/snapshot.db");
    clock.at = START + 15 * MINUTE;
    expectErr(await app.repl.sync(), "TRANSIENT");
    const { code, text } = placedNote(other, own, 5);
    expect(app.notes()).toEqual([
      {
        code,
        text: `${text}; if nothing is done, this process writes a snapshot over ${other} itself, since the other one has ended, when its next listing, five minutes after the one that showed the end, still shows ${other} as the newest`,
      },
    ]);
    shared.refuse("");
    await app.syncUntil(20);
    expect(shared.generations()).toHaveLength(3);
    expect(app.notes()).toEqual([]);
  });

  it.each([
    ["is stopping", (app: ReturnType<typeof live>) => Promise.resolve(app.repl.quiesce())],
    ["sealed its own generation", async (app: ReturnType<typeof live>) => void expectOk(await app.repl.seal())],
  ])("is not written by a process that %s", async (_case, end) => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, other } = await overtaken(shared, clock);
    await ended(copy);
    await app.syncUntil(9);
    await end(app);
    await app.syncUntil(30);
    expect(shared.generations().at(-1)).toBe(other);
  });

  it.each([
    ["refuses", "/supersedes.json", undefined, 0],
    ["refuses", "/snapshot.db.sha256", undefined, 0],
    ["refuses", "/snapshot.db", undefined, 1],
    [
      "denies access to",
      "/snapshot.db",
      Object.assign(new Error("EACCES: permission denied, open 'snapshot.db'"), {
        code: "EACCES",
        path: "snapshot.db",
      }),
      0,
    ],
  ])(
    "leaves nothing but the mark of an upload that may still arrive when the store %s %s, and is tried again by the next listing only",
    async (_how, refused, why, marks) => {
      const shared = sharedStore();
      const clock = { at: START };
      const { app, own, copy, other } = await overtaken(shared, clock);
      await ended(copy);
      await app.syncUntil(9);
      const before = [...shared.blobs.keys()];
      shared.refuse(refused, why);
      clock.at = START + 10 * MINUTE;
      expectErr(await app.repl.sync(), "TRANSIENT");
      const left = [...shared.blobs.keys()].filter((key) => !before.includes(key));
      expect(left.map((key) => key.split("/").at(-1))).toEqual(Array.from({ length: marks }, () => "abandoned.json"));
      expect([...shared.blobs.keys()].filter((key) => !left.includes(key))).toEqual(before);
      expect(app.notes()).toHaveLength(1);

      const puts = shared.calls.put;
      await app.syncUntil(14);
      expect(shared.calls.put).toBe(puts);
      shared.refuse("");
      await app.syncUntil(15);
      expect(shared.generations().slice(0, 2)).toEqual([own, other]);
      expect(shared.generations()).toHaveLength(3);
      expect(app.notes()).toEqual([]);
    },
  );

  it("is named by every later generation of this process while the other one is kept, for one write each, and by none after that", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, other } = await overtaken(shared, clock);
    await ended(copy);
    await app.syncUntil(10);
    const marker = (generation: string): string | undefined => {
      const data = shared.blobs.get(file(generation, "supersedes.json"));
      return data === undefined ? undefined : new TextDecoder().decode(data);
    };
    const named = marker(shared.generations().at(-1) ?? "");
    expect(named).toContain(other);
    const writesOf = async (snapshot: () => Promise<unknown>): Promise<number> => {
      const before = shared.calls.put;
      await snapshot();
      return shared.calls.put - before;
    };

    clock.at = START + 24.5 * 60 * MINUTE;
    expect(await writesOf(app.sync)).toBe(3);
    expect(marker(shared.generations().at(-1) ?? "")).toBe(named);
    for (const hour of [30, 40, 47]) {
      clock.at = START + hour * 60 * MINUTE;
      expect(await writesOf(async () => expectOk(await app.repl.snapshot()))).toBe(3);
      expect(marker(shared.generations().at(-1) ?? "")).toBe(named);
    }

    clock.at = START + 49 * 60 * MINUTE;
    await app.sync();
    expect(shared.generations()).not.toContain(other);
    clock.at += MINUTE;
    expect(await writesOf(async () => expectOk(await app.repl.snapshot()))).toBe(2);
    expect(marker(shared.generations().at(-1) ?? "")).toBeUndefined();
  });

  it("is replaced in the later generations by the one of a second process that ended meanwhile, although the first is still kept", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, other } = await overtaken(shared, clock);
    await ended(copy);
    await app.syncUntil(12);
    const second = live(shared, clock, "second copy");
    second.save();
    const later = await second.sync();
    await ended(second);
    const sealedAt = clock.at;
    await app.syncUntil(25);
    clock.at += MINUTE;
    expectOk(await app.repl.snapshot());
    const named = shared
      .generations()
      .filter((generation) => shared.blobs.has(file(generation, "supersedes.json")))
      .map((generation): unknown =>
        JSON.parse(new TextDecoder().decode(shared.blobs.get(file(generation, "supersedes.json")))),
      );
    expect(named).toEqual([
      { generation: other, sealedAt: expect.any(Number) as unknown },
      { generation: later, sealedAt },
      { generation: later, sealedAt },
    ]);
    expect(shared.generations()).toContain(other);
  });

  it("is not named by a snapshot in the sync that removes the other one", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy, other } = await overtaken(shared, clock);
    await ended(copy);
    await app.syncUntil(10);
    clock.at = START + 49 * 60 * MINUTE;
    await app.sync();
    expect(shared.generations()).not.toContain(other);
    expect(shared.blobs.has(file(shared.generations().at(-1) ?? "", "supersedes.json"))).toBe(false);
  });

  it("is removed with its supersedes.json once the retention is over", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const { app, copy } = await overtaken(shared, clock);
    await ended(copy);
    await app.syncUntil(10);
    const generation = shared.generations().at(-1) ?? "";
    for (const day of [1, 2, 3, 4]) {
      clock.at = START + day * 1440 * MINUTE + 11 * MINUTE;
      app.save();
      await app.sync();
    }
    expect([...shared.blobs.keys()].filter((key) => key.includes(generation))).toEqual([]);
  });
});
