import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpsError } from "./errors.ts";
import { stamp, unstamp } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { restoreFromBlobs } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import {
  blobstoreOf,
  buildDatabase,
  listGenerations,
  promote,
  stableGenerations,
  type PromoteInput,
} from "./replica.ts";
import { serverClock } from "./serverTime.ts";
import { sha256File, vacuumInto } from "./sqlite.ts";
import type * as Sqlite from "./sqlite.ts";
import type { Target, TargetStatus } from "./target.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const vacuums = vi.hoisted(() => ({ sources: [] as string[] }));
vi.mock("./sqlite.ts", async (importOriginal) => {
  const real = await importOriginal<typeof Sqlite>();
  return {
    ...real,
    vacuumInto: (source: string, target: string): void => {
      vacuums.sources.push(source);
      real.vacuumInto(source, target);
    },
  };
});

const SIGNING_KEY = "a-signing-key-of-at-least-thirty-two-characters";

const fast = { delayMs: 1, attempts: 50, sleep: async () => {} };

function target(state: TargetStatus): Target {
  return {
    transport: "promote",
    describe: async () => ({ kind: "test", packages: {} }),
    status: async () => state,
    stop: async () => ({ stoppedAt: 0 }),
    start: async () => {},
    waitReady: async () => true,
  };
}

const hintOf = (refused: Promise<unknown>): Promise<string | undefined> =>
  refused.then(
    () => undefined,
    (error: unknown) => (error instanceof OpsError ? error.hint : undefined),
  );

describe("promote", () => {
  let dir: string;
  let database: string;
  beforeEach(() => {
    dir = tempDir("kestrel-ops-promote-test-");
    database = join(dir, "db.sqlite");
    const db = new DatabaseSync(database);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`CREATE TABLE pages ("id" TEXT PRIMARY KEY, "title" TEXT)`);
    db.exec(`INSERT INTO pages VALUES ('home', 'Home')`);
    db.close();
  });
  afterEach(() => {
    vacuums.sources = [];
    rmSync(dir, { recursive: true, force: true });
  });

  const input = (bucket: MemoryBucket, overrides: Partial<PromoteInput> = {}): PromoteInput => ({
    store: memoryStore(bucket),
    prefix: "database/",
    target: target({ state: "stopped", instances: 0 }),
    database,
    origin: { kind: "restore", source: "prod-20261101T000000Z-manual-abcd" },
    serverNow: () => Date.parse("2026-11-14T12:00:00.250Z"),
    skewMs: 0,
    clock: () => Date.parse("2026-11-14T12:00:00.250Z"),
    poll: fast,
    ...overrides,
  });

  it("refuses unless the target is stopped with no running instance", async () => {
    await expect(
      promote(input(new MemoryBucket("a"), { target: target({ state: "started", instances: 1 }) })),
    ).rejects.toThrow(/must be stopped/);
    await expect(
      promote(input(new MemoryBucket("b"), { target: target({ state: "stopped", instances: 1 }) })),
    ).rejects.toThrow(/1 running instance/);
  });

  it("refuses a marker of another site and an unreadable one before it writes, and passes an absent marker", async () => {
    const other = new MemoryBucket("site-other");
    await memoryStore(other).put("database/replica.json", new TextEncoder().encode(JSON.stringify({ siteId: "b" })));
    await expect(promote(input(other, { siteId: "a" }))).rejects.toThrow(/names siteId "b"/);
    const unreadable = new MemoryBucket("site-unreadable");
    await memoryStore(unreadable).put("database/replica.json", new TextEncoder().encode("{not json"));
    await expect(promote(input(unreadable, { siteId: "a" }))).rejects.toThrow(/holds no readable siteId/);
    expect(other.writes.filter((w) => w.key.includes("/gen/"))).toEqual([]);
    expect(unreadable.writes.filter((w) => w.key.includes("/gen/"))).toEqual([]);
    const absent = new MemoryBucket("site-absent");
    expect((await promote(input(absent, { siteId: "a" }))).generation).toMatch(/^\d{8}T\d{6}Z$/);
  });

  it("refuses when this machine's clock is more than 30 s off the store's", async () => {
    await expect(promote(input(new MemoryBucket("c"), { skewMs: 30_001 }))).rejects.toThrow(/clock is 30 s off/);
    await expect(promote(input(new MemoryBucket("d"), { skewMs: -45_000 }))).rejects.toThrow(/-45 s off/);
  });

  it("names the generation by server time rounded up to the next second and writes origin.json with a nonce", async () => {
    const bucket = new MemoryBucket("e");
    const promoted = await promote(input(bucket));
    expect(promoted.generation).toBe("20261114T120001Z");
    const origin = JSON.parse(
      new TextDecoder().decode(bucket.objects.get(`database/gen/${promoted.generation}/origin.json`)?.data),
    ) as unknown;
    expect(origin).toMatchObject({
      kind: "restore",
      source: "prod-20261101T000000Z-manual-abcd",
      nonce: promoted.nonce,
    });
    expect(promoted.nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it("writes the checksum first, then the snapshot, and origin.json last, with requestedAt as ISO 8601", async () => {
    const bucket = new MemoryBucket("order");
    const promoted = await promote(input(bucket));
    const base = `database/gen/${promoted.generation}/`;
    expect(bucket.writes.filter((w) => w.key.startsWith(base)).map((w) => w.key.slice(base.length))).toEqual([
      "snapshot.db.sha256",
      "snapshot.db",
      "origin.json",
    ]);
    const origin: unknown = JSON.parse(new TextDecoder().decode(bucket.objects.get(`${base}origin.json`)?.data));
    expect(Reflect.get(Object(origin), "requestedAt")).toBe("2026-11-14T12:00:00.250Z");
  });

  it("writes the checksum of the placed snapshot, which a restore of the generation checks", async () => {
    const bucket = new MemoryBucket("checksum");
    const promoted = await promote(input(bucket));
    const key = `database/gen/${promoted.generation}/snapshot.db`;
    expect(JSON.parse(new TextDecoder().decode(bucket.objects.get(`${key}.sha256`)?.data))).toEqual({
      sha256: promoted.sha256,
      size: promoted.bytes,
    });
    const restored = await restoreFromBlobs(
      blobstoreOf(memoryStore(bucket)),
      "database/",
      {},
      join(dir, "restored.db"),
    );
    expect(restored.ok && restored.value.unverified).toEqual([]);
    bucket.objects.set(key, { ...bucket.objects.get(key)!, data: new Uint8Array(promoted.bytes) });
    const refused = await restoreFromBlobs(blobstoreOf(memoryStore(bucket)), "database/", {}, join(dir, "refused.db"));
    expect(refused.ok ? null : refused.error.message).toContain(`${key} does not match its checksum`);
  });

  it("leaves no origin.json behind when the snapshot upload fails", async () => {
    const bucket = new MemoryBucket("failing-snapshot");
    const store = memoryStore(bucket);
    const failing = {
      ...store,
      put: async (key: string, data: Uint8Array, options?: { contentType?: string }) =>
        key.endsWith("/snapshot.db") ? Promise.reject(new Error("network down")) : store.put(key, data, options),
    };
    await expect(promote({ ...input(bucket), store: failing })).rejects.toThrow("network down");
    expect([...bucket.objects.keys()].filter((k) => k.endsWith("/origin.json"))).toEqual([]);
  });

  it("sorts after every existing generation, also one stamped up to 30 s after the store's time", async () => {
    const bucket = new MemoryBucket("f");
    const store = memoryStore(bucket);
    const ahead = stamp(Date.parse("2026-11-14T12:00:20Z"));
    await store.put(`database/gen/${ahead}-00019a8b5c2e${"0".repeat(32)}/snapshot.db`, new Uint8Array([1]));
    await store.put(`database/gen/20261114T115959Z/snapshot.db`, new Uint8Array([1]));
    const promoted = await promote(input(bucket));
    expect(promoted.generation).toBe("20261114T120021Z");
    expect((await listGenerations(store, "database/")).at(-1)?.name).toBe(promoted.generation);
  });

  it("refuses, naming it, a generation stamped more than 30 s after the store's time, and writes nothing", async () => {
    const bucket = new MemoryBucket("f2");
    const store = memoryStore(bucket);
    const future = stamp(Date.parse("2026-11-14T12:10:00Z"));
    await store.put(`database/gen/${future}/snapshot.db`, new Uint8Array([1]));
    const writes = bucket.writes.length;
    await expect(promote(input(bucket))).rejects.toThrow(
      `generation ${future} is stamped 600 s after the store's time`,
    );
    expect(bucket.writes.length).toBe(writes);
  });

  const AHEAD = `20261114T120030Z-00019a8b5c2e${"0".repeat(32)}`;

  it.each([
    ["with a snapshot that arrived late", ["abandoned.json", "snapshot.db"]],
    ["with its marker alone", ["abandoned.json"]],
    ["with a checksum alone", ["snapshot.db.sha256"]],
  ])("sorts after a generation the store may still finish, %s", async (_, files) => {
    const bucket = new MemoryBucket("late");
    const store = memoryStore(bucket);
    await store.put(`database/gen/20261114T115959Z/snapshot.db`, new Uint8Array([1]));
    for (const file of files) await store.put(`database/gen/${AHEAD}/${file}`, new Uint8Array([1]));
    const promoted = await promote(input(bucket));
    expect(promoted.generation).toBe("20261114T120031Z");
    await store.put(`database/gen/${AHEAD}/snapshot.db`, new Uint8Array([1]));
    const snapshots = [...bucket.objects.keys()].filter((k) => k.endsWith("/snapshot.db")).sort();
    expect(snapshots.at(-1)).toBe(`database/gen/${promoted.generation}/snapshot.db`);
  });

  it("fails when a generation the app gave up sorts after the placed one", async () => {
    const bucket = new MemoryBucket("late-marker");
    const store = memoryStore(bucket);
    const beforePlace = async (): Promise<void> => {
      await store.put(`database/gen/${AHEAD}/abandoned.json`, new Uint8Array([1]));
    };
    await expect(promote(input(bucket, { beforePlace, poll: { ...fast, attempts: 3 } }))).rejects.toThrow(
      `promoted generation 20261114T120001Z is not the newest in the listing, where ${AHEAD} follows it`,
    );
  });

  it.each([
    [
      "the app gave up",
      ["abandoned.json", "snapshot.db"],
      "whose snapshot the app gave up after an upload without an answer (abandoned.json), is stamped 600 s after the store's time (limit 30 s); 6.x does not know abandoned.json, so a start on it would take that snapshot, also one that arrives late, for the newest state",
    ],
    [
      "that holds no snapshot",
      ["snapshot.db.sha256"],
      "which holds no snapshot, is stamped 600 s after the store's time (limit 30 s); a start would take its snapshot, should an upload the store has not finished still arrive, for the newest state",
    ],
  ])("refuses a generation %s far ahead of the store's time, with the cause and a way out", async (_, files, cause) => {
    const bucket = new MemoryBucket("late-future");
    const store = memoryStore(bucket);
    await store.put(`database/gen/20261114T115959Z/snapshot.db`, new Uint8Array([1]));
    for (const file of files) await store.put(`database/gen/20261114T121000Z/${file}`, new Uint8Array([1]));
    const writes = bucket.writes.length;
    await expect(promote(input(bucket))).rejects.toMatchObject({
      message: `refusing to promote: generation 20261114T121000Z, ${cause}`,
      hint: "correct the clock of the machine the app runs on, then wait until the store's time has passed 2026-11-14T12:10:00.000Z; to promote before that, move every file of 20261114T121000Z out of gen/, which does not help when a snapshot arrives there after that",
    });
    expect(bucket.writes.length).toBe(writes);
  });

  it("names every generation to move when several the store may still finish are far ahead, and none that the next name passes", async () => {
    const bucket = new MemoryBucket("late-futures");
    const store = memoryStore(bucket);
    const place = (name: string, file: string): Promise<unknown> =>
      store.put(`database/gen/${name}/${file}`, new Uint8Array([1]));
    await place("20261114T115959Z", "snapshot.db");
    await place("20261114T120020Z", "abandoned.json");
    await place("20261114T120500Z", "abandoned.json");
    await place("20261114T120600Z", "snapshot.db.sha256");
    await place("20261114T121000Z", "abandoned.json");
    expect(await hintOf(promote(input(bucket)))).toContain(
      "to promote before that, move every file of 20261114T120500Z, 20261114T120600Z, 20261114T121000Z out of gen/",
    );
    for (const key of [...bucket.objects.keys()]) if (/T12(05|06|10)00Z/.test(key)) bucket.objects.delete(key);
    expect((await promote(input(bucket))).generation).toBe("20261114T120021Z");
  });

  it("does not offer to move generations when one the app ran with is far ahead too", async () => {
    const bucket = new MemoryBucket("late-and-read");
    const store = memoryStore(bucket);
    await store.put("database/gen/20261114T120500Z/snapshot.db", new Uint8Array([1]));
    await store.put("database/gen/20261114T121000Z/abandoned.json", new Uint8Array([1]));
    const hint = await hintOf(promote(input(bucket)));
    expect(hint).toContain("correct the clock");
    expect(hint).not.toContain("move every");
  });

  it("uploads a single file without -wal that reads back with the same hash and passes integrity_check", async () => {
    const bucket = new MemoryBucket("g");
    const promoted = await promote(input(bucket));
    const keys = [...bucket.objects.keys()];
    expect(keys.filter((k) => k.includes("-wal") || k.includes("-shm"))).toEqual([]);
    const snapshot = bucket.objects.get(`database/gen/${promoted.generation}/snapshot.db`)?.data ?? new Uint8Array();
    const copy = join(dir, "read-back.db");
    writeFileSync(copy, snapshot);
    const db = new DatabaseSync(copy, { readOnly: true });
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    expect(db.prepare(`SELECT * FROM pages`).all()).toEqual([{ id: "home", title: "Home" }]);
    db.close();
    expect(readFileSync(copy).byteLength).toBe(promoted.bytes);
  });

  it("uploads a file that still hashes to verifiedSha256 as it is, without VACUUM INTO, and reads it back as before", async () => {
    const vacuumed = join(dir, "vacuumed.db");
    vacuumInto(database, vacuumed);
    const sha256 = sha256File(vacuumed);
    vacuums.sources = [];
    const bucket = new MemoryBucket("v");
    const promoted = await promote(input(bucket, { database: vacuumed, verifiedSha256: sha256 }));
    expect(vacuums.sources).toEqual([]);
    expect(promoted.sha256).toBe(sha256);
    expect(bucket.objects.get(`database/gen/${promoted.generation}/snapshot.db`)?.data).toEqual(
      new Uint8Array(readFileSync(vacuumed)),
    );
  });

  it("copies the file with VACUUM INTO when it hashes to another value than verifiedSha256, or without it", async () => {
    const vacuumed = join(dir, "vacuumed.db");
    vacuumInto(database, vacuumed);
    vacuums.sources = [];
    const changed = await promote(input(new MemoryBucket("w"), { database: vacuumed, verifiedSha256: "0".repeat(64) }));
    expect(vacuums.sources).toEqual([vacuumed]);
    expect(changed.sha256).not.toBe(sha256File(vacuumed));
    const without = await promote(input(new MemoryBucket("x"), { database: vacuumed }));
    expect(vacuums.sources).toEqual([vacuumed, vacuumed]);
    expect(without.sha256).not.toBe(sha256File(vacuumed));
  });

  it("refuses a file that hashes to verifiedSha256 but fails integrity_check once read back", async () => {
    const broken = join(dir, "broken.db");
    vacuumInto(database, broken);
    const page = new Uint8Array(readFileSync(broken));
    page.fill(0xff, 100, page.byteLength);
    writeFileSync(broken, page);
    await expect(
      promote(input(new MemoryBucket("y"), { database: broken, verifiedSha256: sha256File(broken) })),
    ).rejects.toThrow(/read back from the store, fails integrity_check, so it is damaged/);
  });

  it("waits until a lagging listing shows the promoted generation as the newest", async () => {
    const bucket = new MemoryBucket("h", { listLag: 3 });
    const promoted = await promote(input(bucket));
    expect((await stableGenerations(memoryStore(bucket), "database/", fast)).at(-1)?.name).toBe(promoted.generation);
  });

  it("signs the checksum of the placed snapshot with signingKey, which a restore that requires signatures accepts", async () => {
    const bucket = new MemoryBucket("s");
    await promote(input(bucket, { signingKey: SIGNING_KEY }));
    const signing = { key: SIGNING_KEY, prefix: "database/" };
    const restored = await restoreFromBlobs(
      blobstoreOf(memoryStore(bucket)),
      "database/",
      {},
      join(dir, "restored.db"),
      undefined,
      undefined,
      { signing },
    );
    expect(restored.ok && restored.value.unsigned).toEqual([]);
    const unsigned = new MemoryBucket("u");
    await promote(input(unsigned));
    const refused = await restoreFromBlobs(
      blobstoreOf(memoryStore(unsigned)),
      "database/",
      {},
      join(dir, "refused.db"),
      undefined,
      undefined,
      { signing },
    );
    expect(!refused.ok && refused.error.details?.signature).toBe("missing");
  });

  it("rebuilds with signingKey only a generation whose checksums it signed, also one no Kestrel version sealed", async () => {
    const signed = new MemoryBucket("bs");
    await promote(input(signed, { signingKey: SIGNING_KEY }));
    const store = memoryStore(signed);
    const generation = (await listGenerations(store, "database/")).at(-1);
    if (generation === undefined) throw new Error("no generation");
    expect(
      (await buildDatabase(store, "database/", generation, join(dir, "built.db"), undefined, SIGNING_KEY)).unverified,
    ).toBe(0);
    const unsigned = new MemoryBucket("bu");
    await promote(input(unsigned));
    const plain = memoryStore(unsigned);
    const plainGeneration = (await listGenerations(plain, "database/")).at(-1);
    if (plainGeneration === undefined) throw new Error("no generation");
    await expect(
      buildDatabase(plain, "database/", plainGeneration, join(dir, "refused.db"), undefined, SIGNING_KEY),
    ).rejects.toThrow(/carries no signature/);
    await buildDatabase(plain, "database/", plainGeneration, join(dir, "plain.db"));
  });
});

describe("serverClock", () => {
  it("reads the store's clock from the LastModified of a probe, listing again until it appears, and removes the probe", async () => {
    const bucket = new MemoryBucket("clock", { listLag: 2, clock: () => Date.parse("2026-11-14T12:00:00Z") });
    const local = Date.parse("2026-11-14T12:00:40Z");
    const clock = await serverClock(memoryStore(bucket), "kestrel-backups/", "run1", () => local, fast);
    expect(clock.skewMs).toBe(40_000);
    expect(clock.now()).toBe(Date.parse("2026-11-14T12:00:00Z"));
    expect([...bucket.objects.keys()]).toEqual([]);
    expect(unstamp("20261114T120000Z")).toBe(Date.parse("2026-11-14T12:00:00Z"));
  });
});
