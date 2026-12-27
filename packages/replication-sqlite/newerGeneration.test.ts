import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  createReplicationSqlite,
  restoreFromBlobs,
  snapshotTime,
  type Replication,
  type ReplicationOptions,
} from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { newestGeneration } from "./newerGeneration.ts";

const PREFIX = "replica/";
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = Date.UTC(2026, 0, 1);

const open: Array<Replication | DatabaseSync> = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const item of open.splice(0).reverse()) item.close();
});

function sharedStore() {
  const blobs = new Map<string, Uint8Array>();
  const state: {
    lists: number;
    mode: "working" | "failing" | "throwing" | "hanging";
    hidden: string;
    stored: ((key: string) => Promise<boolean>) | null;
  } = { lists: 0, mode: "working", hidden: "", stored: null };
  const store: Blobstore = {
    async put(key, data) {
      blobs.set(key, new Uint8Array(data));
      if (state.stored !== null && !(await state.stored(key)))
        return err(failure("TRANSIENT", "store answered 503 Slow Down"));
      return ok();
    },
    get: async (key) => ok(blobs.get(key) ?? null),
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    move: async () => ok(),
    async list(prefix) {
      state.lists += 1;
      if (state.mode === "hanging") return new Promise(() => {});
      if (state.mode === "throwing") throw new Error("socket hang up");
      if (state.mode === "failing") return err(failure("TRANSIENT", "store answered 503 Slow Down"));
      return ok(
        [...blobs]
          .filter(([key]) => key.startsWith(prefix) && (state.hidden === "" || !key.endsWith(state.hidden)))
          .map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
  return { blobs, store, state };
}

type Shared = ReturnType<typeof sharedStore>;

function server(shared: Shared, clock: { at: number }, name: string, options: ReplicationOptions = {}) {
  const file = join(tempDir("kestrel-repl-newer-"), "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const repl = createReplicationSqlite(
    {
      file,
      prefix: PREFIX,
      checkpointBytes: 64 * 1024 * 1024,
      checkpointSeconds: 7 * 86_400,
      snapshotSeconds: 86_400,
      retentionSeconds: 172_800,
      restoreOnStart: true,
    },
    shared.store,
    () => clock.at,
    { checkIntervalMs: 60_000, ...options },
  );
  open.push(app, repl);
  const save = (): void => void app.prepare("INSERT INTO t (v) VALUES (?)").run(name);
  save();
  return {
    repl,
    save,
    sync: async () => expectOk(await repl.sync()).generation,
    snapshot: async () => expectOk(await repl.snapshot()).generation,
  };
}

const fileOf = (generation: string, name: string): string => `${PREFIX}gen/${generation}/${name}`;
const stampOf = (at: number): string =>
  new Date(at)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");

function place(
  shared: Shared,
  from: string,
  at: number,
  names = ["snapshot.db", "snapshot.db.sha256", "origin.json"],
): string {
  const generation = stampOf(at);
  for (const name of names)
    shared.blobs.set(
      fileOf(generation, name),
      shared.blobs.get(fileOf(from, name)) ?? new TextEncoder().encode(JSON.stringify({ nonce: "n1" })),
    );
  return generation;
}

async function startTakes(shared: Shared): Promise<string> {
  return expectOk(await restoreFromBlobs(shared.store, PREFIX, {}, join(tempDir("kestrel-repl-newer-"), "restored.db")))
    .generation;
}

async function besideAnother() {
  const shared = sharedStore();
  const clock = { at: START };
  const app = server(shared, clock, "app");
  const own = await app.sync();
  clock.at += 30 * SECOND;
  const other = server(shared, clock, "other");
  const generation = await other.sync();
  clock.at += 2 * MINUTE;
  return { shared, clock, app, own, other, generation };
}

describe("the generation a start takes", () => {
  it("is the one with a snapshot whose name sorts last, whatever the order of the points", () => {
    const point = (generation: string, kind: "snapshot" | "wal", at: number) => ({
      generation,
      kind,
      at,
      key: `${generation}/${kind}`,
    });
    const points = [
      point("20260102T000000Z", "snapshot", 2),
      point("20260103T000000Z", "snapshot", 3),
      point("20260101T000000Z", "snapshot", 1),
      point("20260104T000000Z", "wal", 4),
    ];
    expect(newestGeneration(points)).toBe("20260103T000000Z");
    expect(newestGeneration(points, 2)).toBe("20260102T000000Z");
    expect(newestGeneration(points, 0)).toBeNull();
  });
});

describe("the generation in the replica that is newer than the one of this process", () => {
  it.each([
    ["still runs", false],
    ["has ended", true],
  ])("names that of another process that %s, until a snapshot of this process is the newest", async (_case, ended) => {
    const { shared, clock, app, other, generation } = await besideAnother();
    if (ended) expectOk(await other.repl.seal());
    expect(await app.repl.newerGeneration()).toEqual({
      replicaChecked: true,
      listedAt: clock.at,
      generation,
      at: snapshotTime(generation),
      origin: "other-process",
    });
    expect(await startTakes(shared)).toBe(generation);

    const own = await app.snapshot();
    expect(await app.repl.newerGeneration()).toEqual({ replicaChecked: true, listedAt: clock.at, generation: null });
    expect(await startTakes(shared)).toBe(own);
  });

  it("gives the time of the last change the listing shows of the other process", async () => {
    const { clock, app, other, generation } = await besideAnother();
    other.save();
    await other.sync();
    const changedAt = clock.at;
    clock.at += 10 * SECOND;
    expect(await app.repl.newerGeneration()).toMatchObject({ generation, at: changedAt });
  });

  it("is null while another process goes on writing into an older generation", async () => {
    const { shared, clock, app, other } = await besideAnother();
    const own = await app.snapshot();
    clock.at += MINUTE;
    other.save();
    await other.sync();
    clock.at += 2 * MINUTE;
    expect(await app.repl.newerGeneration()).toEqual({ replicaChecked: true, listedAt: clock.at, generation: null });
    expect(await startTakes(shared)).toBe(own);
  });

  it.each([
    ["without a second process", false],
    ["beside a second process", true],
  ])("names a placed restore that waits for a start, %s", async (_case, beside) => {
    const { shared, clock, app, own, other, generation } = await besideAnother();
    if (!beside) for (const key of [...shared.blobs.keys()]) if (key.includes(generation)) shared.blobs.delete(key);
    const placed = place(shared, own, clock.at);
    clock.at += 2 * MINUTE;
    if (beside) {
      other.save();
      await other.sync();
    }
    expect(await app.repl.newerGeneration()).toEqual({
      replicaChecked: true,
      listedAt: clock.at,
      generation: placed,
      at: snapshotTime(placed),
      origin: "placed-restore",
    });
    expect(await startTakes(shared)).toBe(placed);

    const next = await app.snapshot();
    expect(await app.repl.newerGeneration()).toMatchObject({ generation: null });
    expect(await startTakes(shared)).toBe(next);
  });

  it("is null after a snapshot of this process although the note about the placed restore stays", async () => {
    const shared = sharedStore();
    const clock = { at: START };
    const app = server(shared, clock, "app");
    const placed = place(shared, await app.sync(), START + MINUTE);
    clock.at = START + 2 * MINUTE;
    const other = server(shared, clock, "other", {
      placedRestore: { origin: "{}", applied: { generation: placed, nonce: "n1", restoredAt: clock.at } },
    });
    const restored = await other.sync();
    clock.at = START + 6 * MINUTE;
    await app.sync();
    expect(await app.repl.newerGeneration()).toMatchObject({ generation: restored, origin: "other-process" });

    const own = await app.snapshot();
    clock.at += MINUTE;
    other.save();
    await other.sync();
    clock.at += 5 * MINUTE;
    await app.sync();
    expect(app.repl.notes().map((note) => note.code)).toEqual(["restore-elsewhere"]);
    expect(await app.repl.newerGeneration()).toEqual({ replicaChecked: true, listedAt: clock.at, generation: null });
    expect(await startTakes(shared)).toBe(own);
  });

  it("names a placement whose snapshot the listing does not show yet, which a start waits for", async () => {
    const { shared, clock, app, own } = await besideAnother();
    const placed = place(shared, own, clock.at, ["origin.json"]);
    expect(await app.repl.newerGeneration()).toEqual({
      replicaChecked: true,
      listedAt: clock.at,
      generation: placed,
      at: snapshotTime(placed),
      origin: "placed-restore",
    });
  });

  it("names a generation without origin.json that is named by its time alone as one of another process", async () => {
    const { shared, clock, app, own } = await besideAnother();
    const foreign = place(shared, own, clock.at, ["snapshot.db", "snapshot.db.sha256"]);
    expect(await app.repl.newerGeneration()).toMatchObject({ generation: foreign, origin: "other-process" });
  });

  it("is null when the newer generation of another process has segments but no snapshot, which a start does not take", async () => {
    const { shared, app, own, other, generation } = await besideAnother();
    other.save();
    await other.sync();
    shared.blobs.delete(fileOf(generation, "snapshot.db"));
    expect([...shared.blobs.keys()].some((key) => key.startsWith(fileOf(generation, "wal/")))).toBe(true);
    expect(await app.repl.newerGeneration()).toMatchObject({ replicaChecked: true, generation: null });
    expect(await startTakes(shared)).toBe(own);
  });

  it("is null when the listing shows the newest generation of this process late", async () => {
    const { shared, clock, app } = await besideAnother();
    const own = await app.snapshot();
    shared.state.hidden = `${own}/snapshot.db`;
    clock.at += 2 * MINUTE;
    expect(await app.repl.newerGeneration()).toMatchObject({
      replicaChecked: true,
      listedAt: clock.at,
      generation: null,
    });
  });
});

describe("the newer generation while this process uploads a snapshot", () => {
  it.each([
    ["null when nothing else is newer", false],
    ["the one of another process until the store has acknowledged the upload", true],
  ])("is %s", async (_case, beside) => {
    const { shared, clock, app, other, generation } = await besideAnother();
    if (!beside) await app.snapshot();
    clock.at += 2 * MINUTE;
    if (beside) {
      other.save();
      await other.sync();
    }
    const during: unknown[] = [];
    shared.state.stored = async (key) => {
      if (!key.endsWith("/snapshot.db")) return true;
      clock.at += 2 * MINUTE;
      during.push(await app.repl.newerGeneration());
      return true;
    };
    await app.snapshot();
    clock.at += 2 * MINUTE;
    expect(during).toEqual([expect.objectContaining({ replicaChecked: true, generation: beside ? generation : null })]);
    expect(await app.repl.newerGeneration()).toMatchObject({ replicaChecked: true, generation: null });
  });

  it("stays the one of another process when the upload fails after the listing showed it", async () => {
    const { shared, clock, app, generation } = await besideAnother();
    shared.state.stored = async (key) => {
      if (!key.endsWith("/snapshot.db")) return true;
      clock.at += 2 * MINUTE;
      await app.repl.newerGeneration();
      return false;
    };
    expectErr(await app.repl.snapshot(), "TRANSIENT");
    shared.state.stored = null;
    expect(await app.repl.newerGeneration()).toMatchObject({ replicaChecked: true, generation });
    expect(await startTakes(shared)).toBe(generation);
  });
});

describe("a snapshot whose caller names the newer generation it saw", () => {
  const keysOf = (shared: Shared): string[] => [...shared.blobs.keys()].sort();

  it("is refused without a write when another process uploaded one since, and goes ahead once that one is named", async () => {
    const { shared, clock, app, other } = await besideAnother();
    await app.snapshot();
    clock.at += 2 * MINUTE;
    expect(await app.repl.newerGeneration()).toMatchObject({ listedAt: clock.at, generation: null });
    clock.at += 2 * SECOND;
    const uploaded = await other.snapshot();
    expect(await app.repl.newerGeneration()).toMatchObject({ generation: null });
    app.save();
    const before = keysOf(shared);
    shared.state.lists = 0;

    const refused = await app.repl.snapshot({ expectedNewerGeneration: null });
    expect(expectErr(refused, "NEWER_GENERATION")).toMatchObject({
      status: 409,
      retryable: false,
      details: { generation: uploaded, at: snapshotTime(uploaded), origin: "other-process" },
    });
    expect(keysOf(shared)).toEqual(before);
    expect(shared.state.lists).toBe(1);
    expect(await app.repl.newerGeneration()).toMatchObject({ generation: uploaded });
    expect(shared.state.lists).toBe(1);
    expect(await startTakes(shared)).toBe(uploaded);

    const own = expectOk(await app.repl.snapshot({ expectedNewerGeneration: uploaded })).generation;
    expect(await startTakes(shared)).toBe(own);
  });

  it("is refused when a restore was placed over the one it names", async () => {
    const { shared, clock, app, own, generation } = await besideAnother();
    const placed = place(shared, own, clock.at);
    clock.at += SECOND;
    const before = keysOf(shared);
    const { message, hint, details } = expectErr(
      await app.repl.snapshot({ expectedNewerGeneration: generation }),
      "NEWER_GENERATION",
    );
    expect(details).toEqual({ generation: placed, at: snapshotTime(placed), origin: "placed-restore" });
    expect(message).toContain(`${placed}, a placed restore`);
    expect(hint).toContain(`expectedNewerGeneration ${JSON.stringify(placed)}`);
    expect(keysOf(shared)).toEqual(before);
  });

  it("is refused when the one it names is gone and one it did not name is the newest", async () => {
    const { shared, clock, app, other, generation } = await besideAnother();
    clock.at += SECOND;
    const named = await other.snapshot();
    for (const key of [...shared.blobs.keys()]) if (key.includes(named)) shared.blobs.delete(key);
    expect(expectErr(await app.repl.snapshot({ expectedNewerGeneration: named }), "NEWER_GENERATION")).toMatchObject({
      details: { generation, origin: "other-process" },
    });
  });

  it.each([
    ["the one it names is still the newest", (generation: string) => ({ expectedNewerGeneration: generation }), false],
    [
      "the one it names is gone and nothing else is newer",
      (generation: string) => ({ expectedNewerGeneration: generation }),
      true,
    ],
    ["nothing is newer, as it says", () => ({ expectedNewerGeneration: null }), true],
    ["it names none, although another one is newer", () => undefined, false],
    [
      "it leaves the name undefined, although another one is newer",
      () => ({ expectedNewerGeneration: undefined }),
      false,
    ],
  ])("is taken when %s, for one listing", async (_case, expected, gone) => {
    const { shared, app, generation } = await besideAnother();
    if (gone) for (const key of [...shared.blobs.keys()]) if (key.includes(generation)) shared.blobs.delete(key);
    shared.state.lists = 0;
    app.save();
    const own = expectOk(await app.repl.snapshot(expected(generation))).generation;
    expect(shared.state.lists).toBe(1);
    expect(await startTakes(shared)).toBe(own);
  });

  it("ships what the generation before still lacks, as one without a name does", async () => {
    const shipped: string[][] = [];
    for (const expected of [undefined, { expectedNewerGeneration: null }]) {
      const shared = sharedStore();
      const app = server(shared, { at: START }, "app");
      const first = await app.sync();
      app.save();
      expectOk(await app.repl.snapshot(expected));
      shipped.push(
        keysOf(shared)
          .filter((key) => key.startsWith(fileOf(first, "wal/")))
          .map((key) => key.slice(fileOf(first, "wal/").length, -".wal".length).split("-")[0] ?? ""),
      );
    }
    expect(shipped[0]).not.toEqual([]);
    expect(shipped[1]).toEqual(shipped[0]);
  });
});

describe("the newer generation before the first snapshot of the process", () => {
  async function started(shared: Shared, file: string) {
    const deps: Deps = {
      bootStartedAt: Date.now() + MINUTE,
      get<T>(contract: Contract<T>): T {
        if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
        return boundaryCast<T>(shared.store, "host");
      },
      find: <T>(): T | undefined => undefined,
      logger: silentLogger,
      root: tempDir("kestrel-repl-newer-"),
      eventTriggers: [],
    };
    const instance = boundaryCast<Replication>(
      await module.setup(configSchema.parse({ siteId: "test-site", file, prefix: PREFIX }), deps),
      "host",
    );
    open.push(instance);
    return instance;
  }

  it("is null after a start that restored the newest one, and names one that came since", async () => {
    let ahead = 0;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + ahead);
    const shared = sharedStore();
    const clock = { at: Date.now() - 10 * MINUTE };
    const before = server(shared, clock, "before");
    await before.sync();
    const app = await started(shared, join(tempDir("kestrel-repl-newer-"), "site.db"));
    expect(await app.newerGeneration()).toMatchObject({ replicaChecked: true, generation: null });

    clock.at += MINUTE;
    const later = await before.snapshot();
    ahead = 2 * MINUTE;
    expect(await app.newerGeneration()).toMatchObject({
      replicaChecked: true,
      generation: later,
      origin: "other-process",
    });
  });

  it("names the newest one after a start on a file that was there", async () => {
    const shared = sharedStore();
    const file = join(tempDir("kestrel-repl-newer-"), "site.db");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('app')");
    db.close();
    const earlier = await server(shared, { at: Date.now() - 10 * MINUTE }, "earlier").sync();
    const app = await started(shared, file);
    expect(await app.newerGeneration()).toMatchObject({
      replicaChecked: true,
      generation: earlier,
      origin: "other-process",
    });
    expectOk(await app.sync());
    expect(await app.newerGeneration()).toMatchObject({ replicaChecked: true, generation: null });
  });
});

describe("the listing behind the newer generation", () => {
  it("is at most a minute old and answers every read until then, also reads at the same time", async () => {
    const { shared, clock, app, own, generation } = await besideAnother();
    shared.state.lists = 0;
    const listedAt = clock.at;
    await Promise.all(Array.from({ length: 20 }, () => app.repl.newerGeneration()));
    expect(shared.state.lists).toBe(1);

    const placed = place(shared, own, clock.at);
    for (let second = 5; second <= 60; second += 5) {
      clock.at = listedAt + second * SECOND;
      expect(await app.repl.newerGeneration()).toMatchObject({ listedAt, generation });
    }
    expect(shared.state.lists).toBe(1);
    clock.at = listedAt + 61 * SECOND;
    expect(await app.repl.newerGeneration()).toMatchObject({ listedAt: clock.at, generation: placed });
    expect(shared.state.lists).toBe(2);
  });

  it("is made again when the clock went back behind it", async () => {
    const { shared, clock, app } = await besideAnother();
    await app.repl.newerGeneration();
    shared.state.lists = 0;
    clock.at -= 10 * SECOND;
    expect(await app.repl.newerGeneration()).toMatchObject({ replicaChecked: true, listedAt: clock.at });
    expect(shared.state.lists).toBe(1);
  });

  it("is the one a sync, a snapshot or the restore points made, while that is recent enough", async () => {
    const { shared, clock, app, generation } = await besideAnother();
    clock.at = START + 5 * MINUTE;
    await app.sync();
    shared.state.lists = 0;
    clock.at += 50 * SECOND;
    expect(await app.repl.newerGeneration()).toMatchObject({ listedAt: START + 5 * MINUTE, generation });
    expect(shared.state.lists).toBe(0);

    clock.at += MINUTE;
    expect(await app.repl.newerGeneration()).toMatchObject({ listedAt: clock.at });
    expectOk(await app.repl.points());
    expect(shared.state.lists).toBe(1);
    clock.at += 2 * MINUTE;
    app.save();
    await app.sync();
    expectOk(await app.repl.points());
    expect(await app.repl.newerGeneration()).toMatchObject({ listedAt: clock.at });
    expect(shared.state.lists).toBe(2);
  });

  it.each(["failing", "throwing"] as const)(
    "leaves the newer generation unknown when it is %s, and is tried again a minute later, not by every read",
    async (mode) => {
      const { shared, clock, app, generation } = await besideAnother();
      shared.state.mode = mode;
      shared.state.lists = 0;
      const failedAt = clock.at;
      for (let second = 0; second <= 60; second += 5) {
        clock.at = failedAt + second * SECOND;
        expect(await app.repl.newerGeneration()).toEqual({ replicaChecked: false, reason: "listing-failed" });
      }
      expect(shared.state.lists).toBe(1);
      shared.state.mode = "working";
      clock.at = failedAt + 61 * SECOND;
      expect(await app.repl.newerGeneration()).toMatchObject({ replicaChecked: true, generation });
      expect(shared.state.lists).toBe(2);
    },
  );

  it("leaves the newer generation unknown after three seconds without an answer, with at most one more a minute beside it", async () => {
    const { shared, clock, app, generation } = await besideAnother();
    shared.state.mode = "hanging";
    shared.state.lists = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hangingSince = clock.at;
    for (const [second, lists] of [
      [0, 1],
      [30, 1],
      [60, 1],
      [61, 2],
      [121, 2],
    ] as const) {
      clock.at = hangingSince + second * SECOND;
      const answer = app.repl.newerGeneration();
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(await answer).toEqual({ replicaChecked: false, reason: "listing-slow" });
      expect(shared.state.lists).toBe(lists);
    }
    shared.state.mode = "working";
    clock.at = hangingSince + 122 * SECOND;
    expect(await app.repl.newerGeneration()).toMatchObject({ replicaChecked: true, listedAt: clock.at, generation });
  });
});
