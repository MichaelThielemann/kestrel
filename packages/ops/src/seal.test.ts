import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { REPLICATION_PACKAGE } from "./context.ts";
import { jsonBytes } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { buildDatabase, listGenerations, sealOf } from "./replica.ts";
import { createHarness, PREFIXES } from "./harness.fixture.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

function hide(bucket: MemoryBucket, key: string, listings: number): void {
  const object = bucket.objects.get(key);
  if (!object) throw new Error(`${key} expected`);
  object.visibleAfterLists = listings;
}
import { localTarget } from "./target.ts";

describe("seal of a stopped replica", () => {
  it("reads sealed.json first, and a generation without one as unsealed, whatever the target reports about the runtime", async () => {
    const store = memoryStore(new MemoryBucket("seal"));
    await store.put("database/gen/20261114T120000Z/snapshot.db", new Uint8Array([1]));
    await store.put(
      "database/gen/20261114T120000Z/sealed.json",
      jsonBytes({ lineage: 1, lastFrame: 4, segments: 0, at: 1 }),
    );
    await store.put("database/gen/20261114T130000Z/snapshot.db", new Uint8Array([1]));
    const [withSeal, withoutSeal] = await listGenerations(store, "database/");
    if (!withSeal || !withoutSeal) throw new Error("two generations expected");
    const states = async (runtime: string | null) => [
      (await sealOf(store, "database/", withSeal, runtime)).state,
      (await sealOf(store, "database/", withoutSeal, runtime)).state,
    ];
    expect(await states(null)).toEqual(["sealed", "unsealed"]);
    expect(await states("5.8.1")).toEqual(["sealed", "unsealed"]);
    expect(await states("6.0.0")).toEqual(["sealed", "unsealed"]);
  });

  it("reads the Kestrel version a seal names and keeps the runtime version the caller gives", async () => {
    const store = memoryStore(new MemoryBucket("seal-version"));
    await store.put("database/gen/20261114T120000Z/snapshot.db", new Uint8Array([1]));
    await store.put(
      "database/gen/20261114T120000Z/sealed.json",
      jsonBytes({ lineage: 1, lastFrame: 4, segments: 0, at: 1, kestrelVersion: "6.3.1" }),
    );
    const [generation] = await listGenerations(store, "database/");
    if (!generation) throw new Error("a generation expected");
    const unknown = await sealOf(store, "database/", generation, null);
    expect(unknown).toMatchObject({
      state: "sealed",
      runtime: null,
      seal: { lineage: 1, lastFrame: 4, segments: 0, at: 1, kestrelVersion: "6.3.1" },
    });
    expect((await sealOf(store, "database/", generation, "6.0.0")).runtime).toBe("6.0.0");
  });

  it("reads a seal without a Kestrel version as before, and leaves out keys it does not know and a version that is no string", async () => {
    const store = memoryStore(new MemoryBucket("seal-old-format"));
    await store.put("database/gen/20261114T120000Z/snapshot.db", new Uint8Array([1]));
    await store.put(
      "database/gen/20261114T120000Z/sealed.json",
      jsonBytes({ lineage: 1, lastFrame: 4, segments: 0, at: 1 }),
    );
    await store.put("database/gen/20261114T130000Z/snapshot.db", new Uint8Array([1]));
    await store.put(
      "database/gen/20261114T130000Z/sealed.json",
      jsonBytes({ lineage: 1, lastFrame: 4, segments: 0, at: 1, kestrelVersion: 6, writer: "other" }),
    );
    const generations = await listGenerations(store, "database/");
    for (const generation of generations) {
      const report = await sealOf(store, "database/", generation, null);
      expect(report.state).toBe("sealed");
      expect(report.runtime).toBeNull();
      expect(report.seal).toEqual({ lineage: 1, lastFrame: 4, segments: 0, at: 1 });
    }
    expect(generations).toHaveLength(2);
  });
});

describe("seal with a segment count", () => {
  const fast = { delayMs: 1, attempts: 20, sleep: async () => {} };
  const gen = "20261114T120000Z";
  const segment = (seq: number) =>
    `database/gen/${gen}/wal/000001-${String(seq).padStart(6, "0")}-20261114T12000${seq}Z.wal`;

  it("reads sealed.json from the store although the listing does not show it, and lists again until every sealed segment shows", async () => {
    const bucket = new MemoryBucket("seal-lag");
    const store = memoryStore(bucket);
    await store.put(`database/gen/${gen}/snapshot.db`, new Uint8Array([1]));
    await store.put(segment(0), new Uint8Array([2]));
    await store.put(segment(1), new Uint8Array([3]));
    await store.put(`database/gen/${gen}/sealed.json`, jsonBytes({ lineage: 1, lastFrame: 9, segments: 2, at: 1 }));
    hide(bucket, segment(1), 3);
    hide(bucket, `database/gen/${gen}/sealed.json`, 10);
    const [listed] = await listGenerations(store, "database/");
    if (!listed) throw new Error("a generation expected");
    expect(listed.segments).toHaveLength(1);
    const report = await sealOf(store, "database/", listed, "6.0.0", fast);
    expect(report.state).toBe("sealed");
    expect(report.listed.segments.map((s) => s.key)).toEqual([segment(0), segment(1)]);
  });

  it("refuses, naming the generation, when the listing keeps lacking a segment the seal counts", async () => {
    const store = memoryStore(new MemoryBucket("seal-missing"));
    await store.put(`database/gen/${gen}/snapshot.db`, new Uint8Array([1]));
    await store.put(segment(0), new Uint8Array([2]));
    await store.put(`database/gen/${gen}/sealed.json`, jsonBytes({ lineage: 1, lastFrame: 9, segments: 2, at: 1 }));
    const [listed] = await listGenerations(store, "database/");
    if (!listed) throw new Error("a generation expected");
    await expect(sealOf(store, "database/", listed, "6.0.0", fast)).rejects.toThrow(
      `generation ${gen} is sealed with 2 segment(s), the listing shows 1`,
    );
  });

  it("does not take a sealed.json without a segment count for a seal", async () => {
    const store = memoryStore(new MemoryBucket("seal-format"));
    await store.put(`database/gen/${gen}/snapshot.db`, new Uint8Array([1]));
    await store.put(`database/gen/${gen}/sealed.json`, jsonBytes({ lineage: 1, lastFrame: 9, at: 1 }));
    const [listed] = await listGenerations(store, "database/");
    if (!listed) throw new Error("a generation expected");
    expect((await sealOf(store, "database/", listed, "6.0.0", fast)).state).toBe("unsealed");
  });

  it("rebuilds a generation from the listing it is given, also when a later listing lags behind", async () => {
    const bucket = new MemoryBucket("build-listed");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    try {
      await h.app.start();
      await h.app.seed();
      h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'shipped last')`);
      await h.app.stop();
      const newest = (await listGenerations(store, PREFIXES.replica)).at(-1);
      const last = newest?.segments.at(-1);
      if (!newest || !last) throw new Error("a generation with segments expected");
      hide(bucket, last.key, 50);
      const out = join(h.root, "built.db");
      await buildDatabase(store, PREFIXES.replica, newest, out);
      const db = new DatabaseSync(out, { readOnly: true });
      expect(db.prepare(`SELECT "id" FROM pages WHERE "id" = 'late'`).all()).toEqual([{ id: "late" }]);
      db.close();
    } finally {
      await h.dispose();
    }
  });

  it("backs up the last frames of a sealed stop whose newest segment and seal the listing shows late", async () => {
    const bucket = new MemoryBucket("freeze-lag");
    const store = memoryStore(bucket);
    const h = createHarness({ store });
    try {
      await h.app.start();
      await h.app.seed();
      h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'shipped last')`);
      await h.app.stop();
      const newest = (await listGenerations(store, PREFIXES.replica)).at(-1);
      const last = newest?.segments.at(-1);
      const sealed = newest?.files["sealed.json"];
      if (!last || !sealed) throw new Error("a sealed generation with segments expected");
      hide(bucket, last.key, 4);
      hide(bucket, sealed.key, 4);
      const backup = await h.run(["backup", "create", "--freeze", "--yes", "--json"]);
      expect(backup.stderr).toBe("");
      expect(backup.code).toBe(0);
      expect(backup.json.manifest).toMatchObject({ source: { seal: "sealed" }, db: { rows: { pages: 4 } } });
    } finally {
      await h.dispose();
    }
  });
});

describe("checksums of a rebuild", () => {
  async function stoppedReplica(
    name: string,
    change: (store: ReturnType<typeof memoryStore>, generation: string) => Promise<void>,
  ): Promise<{ build: () => Promise<{ unverified: number }>; dispose: () => Promise<void> }> {
    const store = memoryStore(new MemoryBucket(name));
    const h = createHarness({ store });
    await h.app.start();
    await h.app.seed();
    await h.app.stop();
    const newest = (await listGenerations(store, PREFIXES.replica)).at(-1);
    const first = newest?.segments[0];
    if (!newest || !first) throw new Error("a generation with segments expected");
    await store.delete(`${first.key}.sha256`);
    await change(store, newest.name);
    const listed = (await listGenerations(store, PREFIXES.replica)).at(-1) ?? newest;
    return {
      build: () => buildDatabase(store, PREFIXES.replica, listed, join(h.root, "built.db")),
      dispose: () => h.dispose(),
    };
  }

  it("refuses a generation whose seal names a Kestrel version when one of its objects has no checksum", async () => {
    const r = await stoppedReplica("strict-seal", async () => {});
    try {
      await expect(r.build()).rejects.toThrow("has no checksum");
    } finally {
      await r.dispose();
    }
  });

  it("rebuilds a generation whose seal names no Kestrel version, and one without a seal, counting the objects without a checksum", async () => {
    const withoutVersion = await stoppedReplica("seal-without-version", async (store, generation) => {
      const key = `${PREFIXES.replica}gen/${generation}/sealed.json`;
      const seal: unknown = JSON.parse(new TextDecoder().decode((await store.get(key)) ?? new Uint8Array()));
      await store.put(key, jsonBytes({ ...Object(seal), kestrelVersion: undefined }));
    });
    const unsealed = await stoppedReplica("unsealed", async (store, generation) => {
      await store.delete(`${PREFIXES.replica}gen/${generation}/sealed.json`);
    });
    try {
      expect((await withoutVersion.build()).unverified).toBe(1);
      expect((await unsealed.build()).unverified).toBe(1);
    } finally {
      await withoutVersion.dispose();
      await unsealed.dispose();
    }
  });

  for (const [label, content] of [
    ["not JSON", new TextEncoder().encode('{"lineage": 1, ')],
    ["JSON that is no seal", jsonBytes({ kestrelVersion: "6.3.1" })],
  ] as const) {
    it(`refuses a generation whose seal is ${label} instead of rebuilding it unchecked`, async () => {
      const r = await stoppedReplica(`unreadable-seal-${label.length}`, async (store, generation) => {
        await store.put(`${PREFIXES.replica}gen/${generation}/sealed.json`, content);
      });
      try {
        await expect(r.build()).rejects.toThrow("cannot be read as a seal");
      } finally {
        await r.dispose();
      }
    });
  }

  it("still refuses an object that does not match its checksum in a generation without a seal", async () => {
    const r = await stoppedReplica("unsealed-mismatch", async (store, generation) => {
      await store.delete(`${PREFIXES.replica}gen/${generation}/sealed.json`);
      await store.put(
        `${PREFIXES.replica}gen/${generation}/snapshot.db.sha256`,
        jsonBytes({ sha256: "0".repeat(64), size: 1 }),
      );
    });
    try {
      await expect(r.build()).rejects.toThrow("does not match its checksum");
    } finally {
      await r.dispose();
    }
  });
});

describe("segment numbers", () => {
  const fast = { delayMs: 1, attempts: 20, sleep: async () => {} };
  const gen = "20261114T120000Z";
  const segment = (seq: number, prefix = "database/") =>
    `${prefix}gen/${gen}/wal/000001-${String(seq).padStart(6, "0")}-20261114T12000${seq}Z.wal`;

  it("counts the segments of a sealed generation under a replica prefix that itself holds /wal/", async () => {
    const store = memoryStore(new MemoryBucket("seal-nested-prefix"));
    const prefix = "site/wal/";
    await store.put(`${prefix}gen/${gen}/snapshot.db`, new Uint8Array([1]));
    await store.put(segment(0, prefix), new Uint8Array([2]));
    await store.put(segment(1, prefix), new Uint8Array([3]));
    await store.put(`${prefix}gen/${gen}/sealed.json`, jsonBytes({ lineage: 1, lastFrame: 9, segments: 2, at: 1 }));
    const [listed] = await listGenerations(store, prefix);
    if (!listed) throw new Error("a generation expected");
    expect((await sealOf(store, prefix, listed, "6.0.0", fast)).state).toBe("sealed");
  });

  for (const runtime of ["5.8.1", "6.0.0", null]) {
    it(`refuses a generation without a seal whose listing keeps lacking a segment between others, runtime ${runtime ?? "unknown"}`, async () => {
      const store = memoryStore(new MemoryBucket(`gap-${runtime ?? "unknown"}`));
      await store.put(`database/gen/${gen}/snapshot.db`, new Uint8Array([1]));
      await store.put(segment(0), new Uint8Array([2]));
      await store.put(segment(2), new Uint8Array([4]));
      const [listed] = await listGenerations(store, "database/");
      if (!listed) throw new Error("a generation expected");
      await expect(sealOf(store, "database/", listed, runtime, fast)).rejects.toThrow(
        `generation ${gen} lacks segment 1 of the 3 its listing numbers`,
      );
    });
  }

  it("lists a generation without a seal again until a segment between others shows", async () => {
    const bucket = new MemoryBucket("gap-lag");
    const store = memoryStore(bucket);
    await store.put(`database/gen/${gen}/snapshot.db`, new Uint8Array([1]));
    for (const seq of [0, 1, 2]) await store.put(segment(seq), new Uint8Array([seq + 2]));
    hide(bucket, segment(1), 3);
    const [listed] = await listGenerations(store, "database/");
    if (!listed) throw new Error("a generation expected");
    expect(listed.segments).toHaveLength(2);
    const report = await sealOf(store, "database/", listed, "6.0.0", fast);
    expect(report.state).toBe("unsealed");
    expect(report.listed.segments.map((s) => s.key)).toEqual([segment(0), segment(1), segment(2)]);
  });

  it("throws the cause of the first listed segment whose read threw, whichever read threw first", async () => {
    const memory = memoryStore(new MemoryBucket("throwing-reads"));
    await memory.put(`database/gen/${gen}/snapshot.db`, new Uint8Array([1]));
    for (let seq = 0; seq < 6; seq++) await memory.put(segment(seq), new Uint8Array([2]));
    const [listed] = await listGenerations(memory, "database/");
    if (!listed) throw new Error("a generation expected");
    const run = async (behaviour: Record<number, { after: number; throws: boolean }>): Promise<unknown> => {
      const store: typeof memory = {
        ...memory,
        get: async (key) => {
          const seq = [0, 1, 2, 3, 4, 5].find((n) => segment(n) === key);
          const fault = seq === undefined ? undefined : behaviour[seq];
          if (fault === undefined) return memory.get(key);
          await new Promise((resolve) => setTimeout(resolve, fault.after));
          if (fault.throws) throw new Error(`read of segment ${seq} interrupted`);
          return null;
        },
      };
      const dir = tempDir("kestrel-ops-throwing-");
      try {
        await buildDatabase(store, "database/", listed, join(dir, "built.db"));
        return null;
      } catch (error) {
        return error;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(String(await run({ 0: { after: 30, throws: true }, 3: { after: 2, throws: true } }))).toContain(
      "read of segment 0 interrupted",
    );
    expect(
      String(
        await run({ 0: { after: 30, throws: false }, 3: { after: 2, throws: true }, 1: { after: 10, throws: true } }),
      ),
    ).toContain("read of segment 1 interrupted");
  });

  it("does not rebuild a generation from a listing that lacks a segment between others", async () => {
    const store = memoryStore(new MemoryBucket("gap-build"));
    await store.put(`database/gen/${gen}/snapshot.db`, new Uint8Array([1]));
    await store.put(segment(0), new Uint8Array([2]));
    await store.put(segment(2), new Uint8Array([4]));
    const [listed] = await listGenerations(store, "database/");
    if (!listed) throw new Error("a generation expected");
    const dir = tempDir("kestrel-ops-gap-");
    try {
      await expect(buildDatabase(store, "database/", listed, join(dir, "built.db"))).rejects.toThrow(
        `generation ${gen} lacks segment 1 of the 3 its listing numbers`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const mode of [["--freeze"], []]) {
    it(`refuses a ${mode.length > 0 ? "frozen" : "live"} backup of a replica whose newest generation lacks a segment between others`, async () => {
      const bucket = new MemoryBucket(`gap-backup-${mode.length}`);
      const store = memoryStore(bucket);
      const h = createHarness({ store });
      try {
        await h.app.start();
        await h.app.seed();
        h.app.run(`INSERT INTO authn_users VALUES ('u3', 'writer', 'hash-3', '["editor"]', 1, 1, 'writer')`);
        await h.app.sync();
        h.app.run(`INSERT INTO pages VALUES ('late', 'Late', 'shipped last')`);
        await h.app.sync();
        if (mode.length > 0) await h.app.stop();
        const newest = (await listGenerations(store, PREFIXES.replica)).at(-1);
        const segments = newest?.segments ?? [];
        const middle = segments.at(-2);
        if (segments.length < 2 || !middle) throw new Error("a generation with two segments expected");
        bucket.objects.delete(middle.key);
        const backup = await h.run([
          "backup",
          "create",
          ...mode,
          "--yes",
          "--answers",
          h.answers({ "unsealed-stop": "accept" }),
        ]);
        expect(backup.code).toBe(1);
        expect(backup.stderr).toContain(
          mode.length > 0
            ? `is sealed with ${segments.length} segment(s), the listing shows ${segments.length - 1}`
            : `lacks segment ${segments.length - 2} of the ${segments.length} its listing numbers`,
        );
        expect([...bucket.objects.keys()].some((key) => key.endsWith("/manifest.json"))).toBe(false);
      } finally {
        await h.dispose();
      }
    }, 30_000);
  }
});

describe("local target", () => {
  it("finds the replication runtime an app gets through another package, also in a nested node_modules", async () => {
    const root = tempDir("kestrel-ops-runtime-");
    try {
      const app = join(root, "app");
      const layer = join(app, "node_modules", "@example", "layer");
      const nested = join(layer, "node_modules", ...REPLICATION_PACKAGE.split("/"));
      mkdirSync(nested, { recursive: true });
      writeFileSync(
        join(app, "package.json"),
        JSON.stringify({ name: "site", dependencies: { "@example/layer": "2.0.0" } }),
      );
      writeFileSync(
        join(layer, "package.json"),
        JSON.stringify({ name: "@example/layer", version: "2.0.0", dependencies: { [REPLICATION_PACKAGE]: "6.0.0" } }),
      );
      writeFileSync(join(nested, "package.json"), JSON.stringify({ name: REPLICATION_PACKAGE, version: "6.0.0" }));
      const target = await localTarget(
        { dir: "app", database: "kestrel.db", command: ["node", "server.mjs"], disk: "ephemeral" },
        { root, clock: Date.now },
      );
      expect((await target.describe()).packages).toEqual({ "@example/layer": "2.0.0", [REPLICATION_PACKAGE]: "6.0.0" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
