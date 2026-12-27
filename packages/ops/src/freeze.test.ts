import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createHarness, PREFIXES, SECRETS, type Harness } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { listGenerations, type Generation } from "./replica.ts";
import type { ObjectStore } from "./store.ts";

const NO_FRAMES = new TextEncoder().encode("neither a database nor frames");
const FREEZE = ["backup", "create", "--freeze", "--json"];
const QUICK = { poll: { delayMs: 1, attempts: 10 } };

interface Scene {
  h: Harness;
  bucket: MemoryBucket;
  reads: string[];
  stop: { mock: { calls: unknown[] } };
  newest(): Promise<Generation>;
}

async function running(name: string, work: (s: Scene) => Promise<void>): Promise<void> {
  const bucket = new MemoryBucket(name);
  const inner = memoryStore(bucket);
  const reads: string[] = [];
  const store: ObjectStore = {
    ...inner,
    get: (key) => {
      reads.push(key);
      return inner.get(key);
    },
    read: (key, options) => {
      reads.push(key);
      return inner.read(key, options);
    },
  };
  const h = createHarness({ store });
  try {
    await h.app.start();
    await h.app.seed();
    h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'saved later')`);
    await h.app.sync();
    const newest = async (): Promise<Generation> => {
      const generation = (await listGenerations(inner, PREFIXES.replica)).at(-1);
      if (generation === undefined) throw new Error("a generation expected");
      return generation;
    };
    await work({ h, bucket, reads, stop: vi.spyOn(h.app, "stop"), newest });
  } finally {
    await h.dispose();
  }
}

describe("backup create --freeze over a running app", { timeout: 30_000 }, () => {
  for (const [label, damage] of [
    ["a damaged segment", (s: Scene, found: Generation) => s.bucket.tamper(found.segments[0]?.key ?? "", NO_FRAMES)],
    ["a damaged snapshot", (s: Scene, found: Generation) => s.bucket.tamper(found.snapshot?.key ?? "", NO_FRAMES)],
    ["a missing segment", (s: Scene, found: Generation) => void s.bucket.objects.delete(found.segments[0]?.key ?? "")],
  ] as const) {
    it(`refuses before the stop when ${label} keeps the newest generation from being rebuilt`, async () => {
      await running("freeze-unreadable", async (s) => {
        damage(s, await s.newest());
        const writes = s.bucket.writes.length;
        const refused = await s.h.run(
          [...FREEZE, "--yes", "--answers", s.h.answers({ "unsealed-stop": "accept" })],
          QUICK,
        );
        expect(s.stop.mock.calls).toHaveLength(0);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(
          "; no backup was written, and a start on an empty disk cannot take this generation either; nothing was stopped or changed\n",
        );
        expect(refused.stderr).toContain(
          "hint: the running app may still hold a sound database: take a new snapshot there with replication.snapshot, then run the backup again\n",
        );
        expect(s.h.app.starts).toBe(1);
        expect(s.bucket.writes.slice(writes).filter((write) => write.key.includes("objects/"))).toEqual([]);
      });
    });
  }

  it("names the signing key and no new snapshot when the replica is not signed with app.replicaSigningKey", async () => {
    await running("freeze-unsigned", async (s) => {
      s.h.editEnvironments((file) =>
        Reflect.set(Object(file.environments.prod?.app), "replicaSigningKey", { env: "REPLICA_SIGNING_KEY" }),
      );
      const refused = await s.h.run(FREEZE, {
        ...QUICK,
        env: {
          OPS_ACCESS_KEY: SECRETS.accessKeyId,
          OPS_SECRET_KEY: SECRETS.secretAccessKey,
          REPLICA_SIGNING_KEY: "a-signing-key-of-at-least-thirty-two-characters",
        },
      });
      expect(s.stop.mock.calls).toHaveLength(0);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("carries no signature");
      expect(refused.stderr).toContain("; no backup was written; nothing was stopped or changed\n");
      expect(refused.stderr).not.toContain("may still hold a sound database");
    });
  });

  it("reads each object of the generation once when the app wrote nothing more before it stopped", async () => {
    await running("freeze-once", async (s) => {
      const before = await s.newest();
      const start = s.h.app.start.bind(s.h.app);
      let untilStart: string[] = [];
      s.h.app.start = () => {
        untilStart = [...s.reads];
        return start();
      };
      s.reads.length = 0;
      const done = await s.h.run(FREEZE, QUICK);
      expect(done.code).toBe(0);
      const after =
        (await listGenerations(s.h.store, PREFIXES.replica)).find((generation) => generation.name === before.name) ??
        before;
      expect(after.segments.map((info) => info.key)).toEqual(before.segments.map((info) => info.key));
      const objects = [after.snapshot?.key ?? "", ...after.segments.map((info) => info.key)];
      expect(objects.map((key) => untilStart.filter((read) => read === key).length)).toEqual(objects.map(() => 1));
    });
  });

  it("backs up what the app wrote between the check and its stop", async () => {
    await running("freeze-late", async (s) => {
      const stop = s.h.app.stop.bind(s.h.app);
      s.h.app.stop = () => {
        s.h.app.stop = stop;
        s.h.app.run(`INSERT INTO pages VALUES ('last', 'Last', 'saved before the stop')`);
        return stop();
      };
      const done = await s.h.run(FREEZE, QUICK);
      expect(done.code).toBe(0);
      const copy = await s.h.run(
        ["restore", "--to", "local", `${s.h.root}/copy`, "--backup", String(done.json.id), "--json"],
        QUICK,
      );
      expect(copy.code).toBe(0);
      const db = new DatabaseSync(String(copy.json.file), { readOnly: true });
      try {
        expect(db.prepare(`SELECT "title" FROM pages WHERE "id" = 'last'`).get()).toEqual({ title: "Last" });
      } finally {
        db.close();
      }
    });
  });

  it("leaves the app running when a signal arrives while its state is read last", async () => {
    await running("freeze-cancelled", async (s) => {
      const signals = new EventEmitter();
      const status = s.h.app.status.bind(s.h.app);
      s.h.app.status = async () => {
        const found = await status();
        if (s.bucket.writes.some((write) => write.key.includes("/objects/"))) signals.emit("SIGTERM");
        return found;
      };
      const cancelled = await s.h.run(FREEZE, { ...QUICK, signals });
      s.h.app.status = status;
      expect(s.stop.mock.calls).toHaveLength(0);
      expect(cancelled.code).toBe(1);
      expect(cancelled.stderr).toContain("interrupted by SIGTERM; the app was not stopped\n");
      expect(s.h.app.starts).toBe(1);
    });
  });
});
