import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createReplicationSqlite, restoreFromBlobs, type Replication, type ReplicaListing } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { keptUntil } from "./supersedes.ts";

const PREFIX = "replica/";
const MINUTE = 60_000;

const open: Array<Replication | DatabaseSync> = [];
afterEach(() => {
  for (const item of open.splice(0).reverse()) item.close();
});

function memoryStore() {
  const blobs = new Map<string, Uint8Array>();
  let unreadable = "";
  const store: Blobstore = {
    async put(key, data) {
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) =>
      unreadable !== "" && key.endsWith(unreadable)
        ? err(failure("TRANSIENT", "store answered 503 Slow Down"))
        : ok(blobs.get(key) ?? null),
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  return { store, blobs, refuseToRead: (suffix: string) => void (unreadable = suffix) };
}

type Shared = ReturnType<typeof memoryStore>;

function server(shared: Shared, clock: { at: number }, name: string, snapshotSeconds = 86_400) {
  const file = join(tempDir("kestrel-repl-supersedes-"), "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const repl = createReplicationSqlite(
    {
      file,
      prefix: PREFIX,
      checkpointBytes: 64 * 1024 * 1024,
      checkpointSeconds: 7 * 86_400,
      snapshotSeconds,
      retentionSeconds: 172_800,
      restoreOnStart: true,
    },
    shared.store,
    () => clock.at,
    { checkIntervalMs: 60_000 },
  );
  open.push(app, repl);
  return {
    save: () => void app.prepare("INSERT INTO t (v) VALUES (?)").run(name),
    sync: async () => expectOk(await repl.sync()).generation,
    stop: async () => {
      expectOk(await repl.seal());
      repl.close();
      open.splice(open.indexOf(repl), 1);
    },
  };
}

function savedIn(file: string): unknown[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT v, count(*) AS n FROM t GROUP BY v")
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

async function startOnEmptyDisk(shared: Shared) {
  const root = tempDir("kestrel-repl-supersedes-");
  const file = join(root, "site.db");
  const lines: Array<{ level: string; message: string; data: unknown }> = [];
  const log = (level: string) => (message: string, data?: unknown) => void lines.push({ level, message, data });
  const deps: Deps = {
    bootStartedAt: Date.now(),
    get<T>(contract: Contract<T>): T {
      if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(shared.store, "host");
    },
    find: <T>(): T | undefined => undefined,
    logger: { ...silentLogger, info: log("info"), warn: log("warn"), error: log("error") },
    root,
    eventTriggers: [],
  };
  const instance = boundaryCast<Replication>(
    await module.setup(configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }), deps),
    "host",
  );
  open.push(instance);
  return { file, instance, warnings: lines.filter((line) => line.level === "warn") };
}

async function wantedAppStoppedBesideSecondServer(until = 80, snapshotSeconds?: number) {
  const shared = memoryStore();
  const start = Date.now() - (until + 100) * MINUTE;
  const clock = { at: start };
  const second = server(shared, clock, "second server", snapshotSeconds);
  second.save();
  await second.sync();
  clock.at = start + MINUTE;
  const wanted = server(shared, clock, "wanted app");
  wanted.save();
  const wantedGeneration = await wanted.sync();
  clock.at = start + 60 * MINUTE;
  wanted.save();
  await wanted.stop();
  const sealedAt = clock.at;
  let generation = "";
  for (let minute = 61; minute <= until; minute++) {
    clock.at = start + minute * MINUTE;
    generation = await second.sync();
  }
  return { shared, wantedGeneration, sealedAt, generation };
}

describe("a start on an empty disk after a second server wrote its snapshot over the generation of the stopped app", () => {
  it("restores the data of the second server, and says in a warning and a note where that of the stopped app is", async () => {
    const { shared, wantedGeneration, sealedAt, generation } = await wantedAppStoppedBesideSecondServer();
    const { file, instance, warnings } = await startOnEmptyDisk(shared);
    expect(savedIn(file)).toEqual([{ v: "second server", n: 1 }]);

    const listed = Number.parseInt(generation.slice(17, 29), 16);
    const kept = Math.floor(listed / 1000) * 1000 + 172_800_000;
    const facts = { generation, supersededGeneration: wantedGeneration, sealedAt, keptUntil: kept };
    const situation = `replication/sqlite: the missing database file ${file} was restored from generation ${generation}, whose process had written a snapshot over generation ${wantedGeneration} of another process with the configuration of this site, after that one had ended at ${new Date(sealedAt).toISOString()}; what only the ended process saved is not in this database, and the retention keeps that generation at least until ${new Date(kept).toISOString()}`;
    const hint = `if it holds the wanted data, run kestrel restore --generation ${wantedGeneration} of kestrel-ops, or call replication.prepareRestore with that generation and restart on this disk`;
    expect(instance.notes()).toEqual([
      {
        code: "superseded-generation",
        ...facts,
        text: `${situation}; ${hint}. This note goes away with the next start`,
      },
    ]);
    expect(instance.health()).toMatchObject({ ok: true, note: expect.stringContaining(wantedGeneration) as unknown });
    expect(warnings).toContainEqual({ level: "warn", message: situation, data: { file, ...facts, hint } });

    const out = join(tempDir("kestrel-repl-supersedes-"), "by-name.db");
    expectOk(await restoreFromBlobs(shared.store, PREFIX, { generation: wantedGeneration }, out));
    expect(savedIn(out)).toEqual([{ v: "wanted app", n: 2 }]);
  });

  it("says it as well a day later, from a generation the second server took since, and does not pass it on", async () => {
    const { shared, wantedGeneration, sealedAt, generation } = await wantedAppStoppedBesideSecondServer(61 + 24.5 * 60);
    const [taken] = [...shared.blobs.keys()].filter((key) => key.endsWith("/supersedes.json")).sort();
    expect(taken).not.toContain(generation);
    const { file, instance } = await startOnEmptyDisk(shared);
    expect(savedIn(file)).toEqual([{ v: "second server", n: 1 }]);
    expect(instance.notes()).toEqual([
      expect.objectContaining({
        code: "superseded-generation",
        generation,
        supersededGeneration: wantedGeneration,
        sealedAt,
      }),
    ]);

    const own = [expectOk(await instance.sync()).generation, expectOk(await instance.snapshot()).generation];
    expect(own.filter((name) => shared.blobs.has(`${PREFIX}gen/${name}/supersedes.json`))).toEqual([]);
    expect(own).not.toContain(generation);
  });

  it("says it as well when the second server takes a snapshot every five minutes", async () => {
    const { shared, wantedGeneration, sealedAt, generation } = await wantedAppStoppedBesideSecondServer(80, 300);
    const { file, instance } = await startOnEmptyDisk(shared);
    expect(savedIn(file)).toEqual([{ v: "second server", n: 1 }]);
    expect(instance.notes()).toEqual([
      expect.objectContaining({
        code: "superseded-generation",
        generation,
        supersededGeneration: wantedGeneration,
        sealedAt,
      }),
    ]);
  });

  it("says so when the replica no longer holds the generation of the stopped app", async () => {
    const { shared, wantedGeneration } = await wantedAppStoppedBesideSecondServer();
    for (const key of [...shared.blobs.keys()]) if (key.includes(wantedGeneration)) shared.blobs.delete(key);
    const { instance } = await startOnEmptyDisk(shared);
    expect(instance.notes()).toEqual([
      expect.objectContaining({
        code: "superseded-generation",
        keptUntil: null,
        text: expect.stringMatching(/the replica no longer holds that generation\. This note/) as unknown,
      }),
    ]);
  });

  it.each([
    ["cannot be read", (shared: Shared) => shared.refuseToRead("/supersedes.json")],
    [
      "is no JSON",
      (shared: Shared) => {
        for (const key of shared.blobs.keys())
          if (key.endsWith("/supersedes.json")) shared.blobs.set(key, new Uint8Array([1]));
      },
    ],
  ])("starts with a warning when supersedes.json %s", async (_case, spoil) => {
    const { shared, generation } = await wantedAppStoppedBesideSecondServer();
    spoil(shared);
    const { file, instance, warnings } = await startOnEmptyDisk(shared);
    expect(savedIn(file)).toEqual([{ v: "second server", n: 1 }]);
    expect(instance.notes()).toEqual([]);
    expect(warnings).toContainEqual({
      level: "warn",
      message: expect.stringContaining("the supersedes.json, which names that one, could not be read") as unknown,
      data: expect.objectContaining({ generation, hint: expect.any(String) as unknown }) as unknown,
    });
  });

  it("says nothing after a start from any other generation", async () => {
    const shared = memoryStore();
    const app = server(shared, { at: Date.now() - 60 * MINUTE }, "app");
    app.save();
    await app.sync();
    await app.stop();
    const { instance, warnings } = await startOnEmptyDisk(shared);
    expect(instance.notes()).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("how long the retention keeps a generation", () => {
  const at = Date.UTC(2026, 0, 1);
  const point = (generation: string, kind: "snapshot" | "wal", time: number) => ({
    generation,
    kind,
    at: time,
    key: `${generation}/${kind}`,
  });
  const listing = (points: ReplicaListing["points"]): ReplicaListing => ({ points, markers: new Map() });

  it("counts from its last segment or from the generation after it, whichever is later", () => {
    const first = point("20260101T000000Z", "snapshot", at);
    const segment = point("20260101T000000Z", "wal", at + 90_000);
    const next = point("20260101T000100Z", "snapshot", at + 60_000);
    expect(keptUntil(listing([first, next]), "20260101T000000Z", 100)).toBe(at + 160_000);
    expect(keptUntil(listing([first, segment, next]), "20260101T000000Z", 100)).toBe(at + 190_000);
    expect(keptUntil(listing([next]), "20260101T000000Z", 100)).toBeNull();
  });

  it("does not count from a generation that holds only marker files, which the retention does not take for the next one either", () => {
    const first = point("20260101T000000Z", "snapshot", at);
    const next = point("20260101T000100Z", "snapshot", at + 60_000);
    const marked = {
      ...listing([first, next]),
      markers: new Map([["20260101T000030Z", new Set(["abandoned"] as const)]]),
    };
    expect(keptUntil(marked, "20260101T000000Z", 100)).toBe(at + 160_000);
  });
});
