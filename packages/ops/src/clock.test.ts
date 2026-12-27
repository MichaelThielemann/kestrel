import { describe, expect, it } from "vitest";
import type { Origin } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { createHarness, LOCATION, PREFIXES } from "./harness.fixture.ts";
import { stamp } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { listGenerations } from "./replica.ts";

const text = (data: Uint8Array | undefined): string => new TextDecoder().decode(data ?? new Uint8Array());

describe("restore and the store's clock", () => {
  it("refuses a clock more than 30 s off before it stops the app or changes anything", async () => {
    const bucket = new MemoryBucket("skew", { clock: () => Date.now() - 60_000 });
    const h = createHarness({ store: memoryStore(bucket) });
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      h.app.run(`UPDATE pages SET "title" = 'Changed' WHERE "id" = 'home'`);
      await h.app.export();
      await h.app.sync();
      const starts = h.app.starts;
      const refused = await h.run([
        "restore",
        "--backup",
        String(backup.json.id),
        "--yes",
        "--answers",
        h.answers({ "access-changes": "accept" }),
      ]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        "this machine's clock is 60 s off the store's (limit 30 s), so it cannot promote a generation, whose name is a time; nothing was stopped or changed\n",
      );
      expect(refused.stderr).not.toContain("the app stays stopped");
      expect(text(bucket.objects.get(`${PREFIXES.delivery}home/index.html`)?.data)).toContain("<h1>Changed</h1>");
      expect([...bucket.objects.keys()].filter((k) => k.includes("-pre-restore-"))).toEqual([]);
      expect((await h.app.status()).state).toBe("started");
      expect(h.app.starts).toBe(starts);
      expect(h.app.rows("pages")).toContainEqual({ id: "home", title: "Changed", body: "Welcome" });
    } finally {
      await h.dispose();
    }
  });

  it("refuses a replica whose newest generation is stamped more than 30 s after the store's time before it stops the app or changes anything", async () => {
    const bucket = new MemoryBucket("future");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    let slept = 0;
    const sleep = async (ms: number): Promise<void> => {
      slept += ms;
    };
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"]);
      expect(backup.code).toBe(0);
      h.app.run(`UPDATE pages SET "title" = 'Changed' WHERE "id" = 'home'`);
      await h.app.export();
      await h.app.stop();
      const newest = (await listGenerations(store, PREFIXES.replica)).at(-1);
      const future = stamp(Date.now() + 2 * 60 * 1000);
      const sealed = newest?.files["sealed.json"];
      if (!newest?.snapshot || !sealed) throw new Error("a sealed generation expected");
      for (const key of [newest.snapshot.key, `${newest.snapshot.key}.sha256`])
        await store.copy(key, key.replace(newest.name, future));
      for (const segment of newest.segments)
        for (const key of [segment.key, `${segment.key}.sha256`])
          await store.copy(key, key.replace(newest.name, future));
      await store.copy(sealed.key, `${PREFIXES.replica}gen/${future}/sealed.json`);
      const origin: Origin = {
        kind: "restore",
        source: "a tool whose clock ran ahead",
        requestedAt: new Date(Date.now() + 2 * 60 * 1000).toISOString(),
        nonce: "ahead",
      };
      await store.put(`${PREFIXES.replica}gen/${future}/origin.json`, new TextEncoder().encode(JSON.stringify(origin)));
      await h.app.start();
      const writesBefore = bucket.writes.length;
      const starts = h.app.starts;
      const refused = await h.run(
        [
          "restore",
          "--backup",
          String(backup.json.id),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept" }),
        ],
        { poll: { delayMs: 5, attempts: 200, sleep } },
      );
      expect(refused.code).toBe(1);
      expect(refused.stderr).toMatch(new RegExp(`generation ${future}(-[0-9a-f]+)? is stamped`));
      expect(refused.stderr).not.toContain("the app stays stopped");
      expect(slept).toBeLessThan(60_000);
      const changed = bucket.writes
        .slice(writesBefore)
        .filter((w) => !w.key.startsWith(LOCATION) && !w.key.startsWith(`${PREFIXES.replica}gen/`));
      expect(changed).toEqual([]);
      expect(text(bucket.objects.get(`${PREFIXES.delivery}home/index.html`)?.data)).toContain("<h1>Changed</h1>");
      expect(h.app.starts).toBe(starts);
      expect((await h.app.status()).state).toBe("started");
    } finally {
      await h.dispose();
    }
  });

  it("measures the clock at the app's store, not at a separate backup store", async () => {
    const appBucket = new MemoryBucket("app-clock");
    const backupBucket = new MemoryBucket("backup-clock", { clock: () => Date.now() - 45_000 });
    const app = memoryStore(appBucket);
    const backups = memoryStore(backupBucket);
    const h = createHarness({ store: app });
    h.editEnvironments((file) => {
      const prod = file.environments.prod ?? {};
      prod.backups = { prefix: LOCATION, storage: { bucket: "backup-clock" } };
    });
    const stores = { stores: (config: { bucket: string }) => (config.bucket === "backup-clock" ? backups : app) };
    try {
      await h.app.start();
      await h.app.seed();
      const backup = await h.run(["backup", "create", "--freeze", "--json"], stores);
      expect(backup.code).toBe(0);
      const status = await h.run(["status", "--json"], stores);
      expect(Math.abs(Number(status.json.clockSkewMs))).toBeLessThan(5_000);
      const restored = await h.run(
        [
          "restore",
          "--backup",
          String(backup.json.id),
          "--yes",
          "--answers",
          h.answers({ "access-changes": "accept" }),
          "--json",
        ],
        stores,
      );
      expect(restored.stderr).toBe("");
      expect(restored.code).toBe(0);
      expect([...appBucket.objects.keys()].filter((k) => k.includes("/probes/") || k.startsWith("probes/"))).toEqual(
        [],
      );
    } finally {
      await h.dispose();
    }
  });
});
