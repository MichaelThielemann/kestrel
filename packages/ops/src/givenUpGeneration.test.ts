import { describe, expect, it } from "vitest";
import { createHarness, PREFIXES, type Harness } from "./harness.fixture.ts";
import { jsonBytes, stamp } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { listGenerations, stableGenerations } from "./replica.ts";

const GEN = `${PREFIXES.replica}gen/`;

async function withReplica(run: (h: Harness, bucket: MemoryBucket) => Promise<void>): Promise<void> {
  const bucket = new MemoryBucket("given-up");
  const h = createHarness({ store: memoryStore(bucket) });
  try {
    await h.app.start();
    await h.app.seed();
    await run(h, bucket);
  } finally {
    await h.dispose();
  }
}

async function lateSnapshot(h: Harness): Promise<{ current: string; late: string }> {
  const newest = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
  if (newest === undefined || newest.snapshot === null) throw new Error("the seeded replica has a generation");
  const at = newest.lastFrameAt + 5000;
  const order = at.toString(16).padStart(12, "0");
  const late = `${stamp(at)}-${order}${order}${"0".repeat(20)}`;
  const before = await h.store.get(newest.snapshot.key);
  await h.store.put(`${GEN}${late}/abandoned.json`, jsonBytes({ at }));
  expect((await listGenerations(h.store, PREFIXES.replica)).at(-1)?.name).toBe(newest.name);
  await h.store.put(`${GEN}${late}/snapshot.db`, before ?? new Uint8Array());
  return { current: newest.name, late };
}

describe("a generation the app gave up whose snapshot arrives afterwards", { timeout: 30_000 }, () => {
  it("is not listed, so the generation before it stays the newest", async () => {
    await withReplica(async (h) => {
      const { current, late } = await lateSnapshot(h);
      expect(late > current).toBe(true);
      const generations = await stableGenerations(h.store, PREFIXES.replica, { sleep: () => Promise.resolve() });
      expect(generations.map((g) => g.name)).not.toContain(late);
      expect(generations.at(-1)?.name).toBe(current);
    });
  });

  it("is not what a backup holds: it is made from the generation before it, with what was saved last", async () => {
    await withReplica(async (h) => {
      const { current } = await lateSnapshot(h);
      const backup = await h.run(["backup", "create", "--yes", "--json"]);
      expect(backup.code, backup.stderr).toBe(0);
      expect(JSON.stringify(backup.json)).toContain(current);
    });
  });

  it("is named as the reason when nothing else is there, with what to do", async () => {
    await withReplica(async (h, bucket) => {
      const { late } = await lateSnapshot(h);
      for (const key of [...bucket.objects.keys()])
        if (key.startsWith(GEN) && !key.startsWith(`${GEN}${late}/`)) bucket.objects.delete(key);
      const refused = await h.run(["backup", "create", "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        `the replica under ${PREFIXES.replica} has no generation but 1 whose snapshot the app gave up after an upload without an answer (abandoned.json), the newest ${late}, so there is no database to read\nhint: when the app runs, take a new snapshot there with replication.snapshot, which stores its whole database; without a running app, restore a backup\n`,
      );
    });
  });
});
