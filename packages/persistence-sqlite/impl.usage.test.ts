import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boot, defineConfig, definePipeline, silentLogger } from "@michaelthielemann/kestrel";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createPersistenceSqlite, type PersistenceSqlite } from "./impl.ts";
import module from "./module.ts";

const NONE = { count: 0, over10Ms: 0, timedOut: 0, totalMs: 0, maxMs: 0 };

function testClock(tickMs = 0) {
  const clock = {
    at: 0,
    reads: 0,
    now: () => {
      clock.reads += 1;
      return (clock.at += tickMs);
    },
    pass: (ms: number) => void (clock.at += ms),
  };
  return clock;
}

async function openStore(clock: ReturnType<typeof testClock>, acquireTimeoutMs?: number): Promise<PersistenceSqlite> {
  const db = createPersistenceSqlite(
    { file: ":memory:", ...(acquireTimeoutMs === undefined ? {} : { acquireTimeoutMs }) },
    { now: clock.now },
  );
  expectOk(await db.ensureCollection("rows", { name: "string", n: "number" }));
  expectOk(await db.createOne("rows", { id: "a", name: "alpha", n: 1 }));
  return db;
}

async function held(db: PersistenceSqlite, whileHeld: () => Promise<void> | void): Promise<void> {
  const outcome = await db.scope({ pipeline: "p", group: 1 }, async () => {
    await whileHeld();
    return "commit";
  });
  expect(outcome.kind).toBe("settled");
}

describe("persistence/sqlite usage()", () => {
  it("starts at zero, and counts a call that gets its turn at once as a wait of nothing", async () => {
    const clock = testClock();
    const db = createPersistenceSqlite({ file: ":memory:" }, { now: clock.now });
    expect(db.usage()).toEqual({ busyMs: 0, waits: NONE });
    expectOk(await db.ensureCollection("rows", { name: "string" }));
    expect(db.usage()).toEqual({ busyMs: 0, waits: { ...NONE, count: 1 } });
    db.close();
  });

  it("counts how long a call waited behind a group, and leaves the wait of the group and of the calls inside it out", async () => {
    const clock = testClock();
    const db = await openStore(clock);
    const before = db.usage().waits.count;
    const first = held(db, async () => {
      expectOk(await db.findOne("rows", { id: "a" }));
      clock.pass(10);
    });
    const second = held(db, () => clock.pass(40));
    const waiting = db.findOne("rows", { id: "a" });
    await Promise.all([first, second, waiting]);
    expect(db.usage().waits).toEqual({ count: before + 1, over10Ms: 1, timedOut: 0, totalMs: 50, maxMs: 50 });
    db.close();
  });

  it("does not count a wait of exactly 10 ms as longer, and keeps the longest", async () => {
    const clock = testClock();
    const db = await openStore(clock);
    for (const ms of [10, 25, 11]) {
      const group = held(db, () => clock.pass(ms));
      const waiting = db.count("rows", {});
      await group;
      expectOk(await waiting);
    }
    expect(db.usage().waits).toMatchObject({ over10Ms: 2, totalMs: 46, maxMs: 25 });
    db.close();
  });

  it("counts a call that gave up waiting once, with the time it waited", async () => {
    const clock = testClock();
    const db = await openStore(clock, 20);
    const before = db.usage().waits.count;
    let abandoned: Awaited<ReturnType<typeof db.findOne>> | undefined;
    const waited = held(db, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      clock.pass(20);
      abandoned = await call;
    });
    const call = db.findOne("rows", { id: "a" });
    await waited;
    expect(abandoned).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    expect(db.usage().waits).toEqual({ count: before + 1, over10Ms: 1, timedOut: 1, totalMs: 20, maxMs: 20 });
    expectOk(await db.findOne("rows", { id: "a" }));
    expect(db.usage().waits).toMatchObject({ count: before + 2, timedOut: 1 });
    db.close();
  });

  it("adds the time a call runs to busyMs and not the time it waited", async () => {
    const clock = testClock(1);
    const db = await openStore(clock);
    const before = db.usage().busyMs;
    const group = held(db, () => clock.pass(1000));
    const waiting = db.findOne("rows", { id: "a" });
    await group;
    expectOk(await waiting);
    expect(db.usage().busyMs - before).toBe(3);
    db.close();
  });

  it("counts the begin, every call, the commit or the rollback of a group as busy", async () => {
    const clock = testClock(1);
    const db = await openStore(clock);
    for (const verdict of ["commit", "rollback"] as const) {
      const before = db.usage().busyMs;
      await db.scope({ pipeline: "p", group: 1 }, async () => {
        expectOk(await db.updateOne("rows", "a", { n: 2 }));
        expectOk(await db.findOne("rows", { id: "a" }));
        expect(() => db.checkpoint()).toThrow();
        return verdict;
      });
      expect(db.usage().busyMs - before).toBe(5);
    }
    db.close();
  });

  it("counts a call that throws, and goes on", async () => {
    const clock = testClock(1);
    const db = await openStore(clock);
    const before = db.usage();
    await expect(db.findOne("nowhere", { name: "alpha" })).rejects.toThrow("unknown collection");
    expect(db.usage().busyMs - before.busyMs).toBe(1);
    expect(db.usage().waits.count - before.waits.count).toBe(1);
    expectOk(await db.findOne("rows", { id: "a" }));
    db.close();
  });

  it("reads the clock at most three times per call, and twice inside a group, however many rows it handles", async () => {
    const dir = tempDir("kestrel-sqlite-usage-");
    const clock = testClock();
    const db = createPersistenceSqlite({ file: join(dir, "t.db") }, { now: clock.now });
    const many = (from: string) => Array.from({ length: 20 }, (_, i) => ({ id: `${from}${i}`, name: "row", n: i }));
    const calls: Record<string, (from: string) => Promise<unknown>> = {
      ensureCollection: () => db.ensureCollection("rows", { name: "string", n: "number" }, { indexes: [["name"]] }),
      createMany: (from) => db.createMany("rows", many(from)),
      createOne: (from) => db.createOne("rows", { id: from, name: "one", n: 1 }),
      findOne: (from) => db.findOne("rows", { id: from }),
      findMany: () => db.findMany("rows", { name: "row" }, { limit: 5, withTotal: true }),
      count: () => db.count("rows", {}),
      updateOne: (from) => db.updateOne("rows", from, { n: 2 }),
      updateMany: () => db.updateMany("rows", { name: "row" }, { n: 3 }),
      deleteOne: (from) => db.deleteOne("rows", from),
      deleteMany: () => db.deleteMany("rows", { name: "row" }),
      checkpoint: () => db.checkpoint(),
      snapshot: () => db.snapshot(join(dir, "copy.db")),
    };
    const reads = async (fn: () => Promise<unknown>): Promise<number> => {
      const before = clock.reads;
      await fn();
      return clock.reads - before;
    };
    try {
      for (const [name, call] of Object.entries(calls)) expect([name, await reads(() => call("x"))]).toEqual([name, 3]);
      const inside: Array<[string, number]> = [];
      const group = await reads(() =>
        held(db, async () => {
          for (const name of [
            "createMany",
            "createOne",
            "findOne",
            "findMany",
            "count",
            "updateOne",
            "updateMany",
            "deleteOne",
            "deleteMany",
          ])
            inside.push([name, await reads(() => calls[name]!("y"))]);
        }),
      );
      expect(inside.filter(([, count]) => count !== 2)).toEqual([]);
      expect(group - 2 * inside.length).toBe(4);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is what the module answers for the instance", async () => {
    const kestrel = await boot({
      config: defineConfig({
        modules: [{ use: "persistence", config: { file: ":memory:" } }],
        triggers: [],
        http: null,
      }),
      modules: { persistence: module },
      pipelines: [definePipeline({ name: "snapshotless", steps: ["persistence.checkpoint"] })],
      logger: silentLogger,
    });
    expect((await kestrel.run("snapshotless", { trigger: { kind: "cron", name: "test" } })).status).toBe(200);
    expect(kestrel.usage()).toMatchObject([{ module: "persistence/sqlite", waits: { count: 1, timedOut: 0 } }]);
    expect(kestrel.usage()[0]!.busyMs).toBeGreaterThan(0);
    await kestrel.stop();
  });
});
