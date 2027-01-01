import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type TeardownOptions } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceSqlite from "@michaelthielemann/kestrel-persistence-sqlite";
import replication from "@michaelthielemann/kestrel-replication-sqlite";
import { restoreFromBlobs } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
let kestrel: Kestrel | null = null;

afterEach(async () => {
  await Promise.race([kestrel?.stop({ timeoutMs: 100 }), sleep(2_000)]);
  kestrel = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

function dump(file: string): Record<string, unknown[]> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = boundaryCast<{ name: string }[]>(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(),
      "host",
    );
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all()]));
  } finally {
    db.close();
  }
}

async function withWaitingRun(atomic: boolean) {
  const dir = tempDir("kestrel-shutdown-run-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const order: string[] = [];
  const entered = gate();
  const finish = gate();
  const written = gate();
  const late: { outcome?: string } = {};
  const seen = { stopping: false, logged: [] as string[] };
  const onShipping = { run: async (): Promise<void> => {} };

  const blobs = new Map<string, Uint8Array>();
  const blobstore: Blobstore = {
    async put(key, data) {
      if (seen.stopping) await onShipping.run();
      blobs.set(key, new Uint8Array(data));
      if (key.endsWith("/sealed.json")) order.push("replica sealed");
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const blob = blobs.get(from);
      if (blob) blobs.set(to, blob);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, blob]) => ({ key, size: blob.byteLength })),
      );
    },
  };
  const store = defineModule({
    name: "blobstore/memory",
    provides: [BLOBSTORE],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => blobstore,
  });
  const probe = defineModule({
    name: "probe/run",
    provides: [],
    requires: [PERSISTENCE],
    configSchema: z.object({}).strict(),
    async setup(_config, deps) {
      const db = deps.get(PERSISTENCE);
      expectOk(await db.ensureCollection("notes", { title: "string" }));
      return db;
    },
    steps: (db) => ({
      draft: async (ctx: Context) => {
        expectOk(await db.createOne("notes", { id: "draft", title: "draft" }));
        return ok(ctx);
      },
      finish: async (ctx: Context) => {
        entered.open();
        await finish.opened;
        try {
          const created = await db.createOne("notes", { id: "late", title: "late" });
          late.outcome = created.ok ? "committed" : "refused";
        } catch {
          late.outcome = "refused";
        }
        written.open();
        return ok(ctx);
      },
    }),
    describe: () => ({
      draft: { summary: "writes a draft", reads: [], writes: [], atomicSafe: true },
      finish: { summary: "waits, then writes", reads: [], writes: [], atomicSafe: true },
    }),
  });
  const database = {
    ...persistenceSqlite,
    async teardown(instance: unknown, options?: TeardownOptions) {
      await persistenceSqlite.teardown?.(boundaryCast(instance, "host"), options);
      order.push("database closed");
    },
  };

  kestrel = await boot({
    config: {
      modules: [
        { use: "./blobs", config: {} },
        { use: "./replication", config: { file, restoreOnStart: false, siteId: "test-site" } },
        { use: "./database", config: { file } },
        { use: "./bus", config: {} },
        { use: "./queue", config: { pollMs: 10, relayPipelines: [] } },
        { use: "./probe", config: {} },
      ],
      triggers: [{ event: "saved", pipeline: "consume" }],
      http: null,
    },
    modules: {
      "./blobs": store,
      "./replication": replication,
      "./database": database,
      "./bus": eventsInmemory,
      "./queue": eventsQueue,
      "./probe": probe,
    },
    pipelines: [
      definePipeline({ name: "publish", steps: ["events.emit:saved"] }),
      definePipeline({
        name: "consume",
        steps: atomic ? [{ atomic: ["probe.draft", "probe.finish"] }] : ["probe.draft", "probe.finish"],
      }),
    ],
    logger: { ...silentLogger, error: (message: string) => seen.logged.push(message) },
  });
  await kestrel.start();
  const published = await kestrel.run("publish", { trigger: { kind: "cron", name: "* * * * *" } });
  expect(published.status).toBe(200);
  await Promise.race([entered.opened, sleep(3_000).then(() => Promise.reject(new Error(seen.logged.join("; "))))]);

  const restored = async () => {
    const out = join(dir, "restored.db");
    expectOk(await restoreFromBlobs(blobstore, "replica/", {}, out));
    return dump(out);
  };
  const stop = async () => {
    seen.stopping = true;
    const k = boundaryCast<Kestrel>(kestrel, "host");
    const ended = await Promise.race([k.stop({ timeoutMs: 100 }), sleep(5_000).then(() => "still stopping" as const)]);
    if (ended !== "still stopping") kestrel = null;
    return ended;
  };
  return { file, order, finish, written, late, seen, onShipping, restored, stop };
}

const abandoned = "events/queue: a run was still going when the shutdown deadline ran out and is left behind";

describe("stop while a run of the queue's worker goes on", () => {
  for (const [kind, atomic] of [
    ["outside an atomic group", false],
    ["inside an atomic group", true],
  ] as const) {
    it(`seals after the database is closed when a run ${kind} does not end, and refuses what that run writes later`, async () => {
      const { file, order, finish, written, late, seen, onShipping, restored, stop } = await withWaitingRun(atomic);
      onShipping.run = async () => {
        finish.open();
        await written.opened;
      };
      expect(await stop()).toEqual({ drained: false });
      finish.open();
      await written.opened;
      expect(order).toEqual(["database closed", "replica sealed"]);
      expect(late.outcome).toBe("refused");
      expect(seen.logged).toContain(abandoned);
      const local = dump(file);
      expect(await restored()).toEqual(local);
      expect(local.events_queue).toHaveLength(1);
      expect(JSON.stringify(local.events_queue)).toContain("running");
      expect(JSON.stringify(local)).not.toContain("late");
      expect(JSON.stringify(local).includes("draft")).toBe(!atomic);
    }, 30_000);
  }

  it("waits for a run that ends within the teardown's deadline and ships what it wrote", async () => {
    const { file, order, finish, late, seen, restored, stop } = await withWaitingRun(false);
    setTimeout(() => finish.open(), 400);
    expect(await stop()).toEqual({ drained: false });
    expect(order).toEqual(["database closed", "replica sealed"]);
    expect(late.outcome).toBe("committed");
    expect(seen.logged).not.toContain(abandoned);
    const local = dump(file);
    expect(await restored()).toEqual(local);
    expect(JSON.stringify(local)).toContain("late");
    expect(JSON.stringify(local.events_queue)).toContain("done");
  }, 30_000);
});
