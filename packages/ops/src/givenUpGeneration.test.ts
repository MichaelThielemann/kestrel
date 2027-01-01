import { describe, expect, it } from "vitest";
import { createHarness, PREFIXES, type Harness } from "./harness.fixture.ts";
import { jsonBytes, stamp, unstamp } from "./layout.ts";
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

async function onlyGivenUp(h: Harness, bucket: MemoryBucket): Promise<{ late: string }> {
  const { late } = await lateSnapshot(h);
  for (const key of [...bucket.objects.keys()])
    if (key.startsWith(GEN) && !key.startsWith(`${GEN}${late}/`)) bucket.objects.delete(key);
  return { late };
}

const nothingElse = (late: string): string =>
  `the replica under ${PREFIXES.replica} has no generation but 1 whose snapshot the app gave up after an upload without an answer (abandoned.json), the newest ${late}, so there is no database to read`;

const NOTHING_ELSE_HINT =
  "\nhint: when the app runs, take a new snapshot there with replication.snapshot, which stores its whole database; without a running app, restore a backup\n";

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

  it("is refused as the target of a restore by its name, with the cause", async () => {
    await withReplica(async (h) => {
      const { current, late } = await lateSnapshot(h);
      const refused = await h.run(["restore", "--generation", late, "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        `generation ${late} is one the app gave up after the upload of its snapshot ended without an answer (abandoned.json); the app went on in the generation before it, so a snapshot there lacks what was saved since; the replica holds 1 generation(s), from ${current} `,
      );
      expect(refused.stderr).toContain("hint: choose a generation of that range\n");
    });
  });

  it("does not stop a restore, which places its generation after it", async () => {
    await withReplica(async (h) => {
      const backup = await h.run(["backup", "create", "--yes", "--json"]);
      expect(backup.code, backup.stderr).toBe(0);
      h.app.run(`UPDATE pages SET "title" = 'Changed' WHERE "id" = 'home'`);
      await h.app.sync();
      const { late } = await lateSnapshot(h);
      const answers = h.answers({ "access-changes": "accept" });
      const restored = await h.run(["restore", "--backup", String(backup.json.id), "--yes", "--answers", answers]);
      expect(restored.code, restored.stderr).toBe(0);
      const placed = (await listGenerations(h.store, PREFIXES.replica)).filter((g) => /^\d{8}T\d{6}Z$/.test(g.name));
      expect(placed).toHaveLength(1);
      expect((placed[0]?.name ?? "") > late).toBe(true);
    });
  });

  it.each([
    ["by time", (late: string) => ["--at", new Date(unstamp(late.slice(0, 16)) + 60_000).toISOString()]],
    ["by name", (late: string) => ["--generation", late]],
  ])("is named as the reason when nothing else is there to restore %s", async (_, target) => {
    await withReplica(async (h, bucket) => {
      const { late } = await onlyGivenUp(h, bucket);
      const refused = await h.run(["restore", ...target(late), "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(nothingElse(late));
      expect(refused.stderr).toContain(NOTHING_ELSE_HINT);
      expect(refused.stderr).not.toContain("choose a");
    });
  });

  it("is named as the reason when nothing else is there, with what to do", async () => {
    await withReplica(async (h, bucket) => {
      const { late } = await onlyGivenUp(h, bucket);
      const refused = await h.run(["backup", "create", "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(nothingElse(late));
      expect(refused.stderr).toContain(NOTHING_ELSE_HINT);
    });
  });
});
