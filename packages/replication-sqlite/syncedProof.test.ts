import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createReplicationSqlite, listReplica, markerKey, type PlacedRestore, type Replication } from "./impl.ts";

const PREFIX = "replica/";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 0, 1);
const PLACED: PlacedRestore = {
  applied: { generation: "20251231T235900Z", nonce: "n1", restoredAt: START },
  origin: JSON.stringify({ kind: "upgrade", source: "b1", requestedAt: "2025-12-31T23:59:00.000Z", nonce: "n1" }),
};

function memoryBlobs() {
  const stored = new Map<string, Uint8Array>();
  const written: string[] = [];
  const hooks: { refuses: (key: string) => boolean; onPut: (key: string) => void } = {
    refuses: () => false,
    onPut: () => undefined,
  };
  const blobs: Blobstore = {
    async put(key, data) {
      hooks.onPut(key);
      if (hooks.refuses(key)) return err(failure("TRANSIENT", `the store answered 503 to ${key}`));
      stored.set(key, new Uint8Array(data));
      written.push(key);
      return ok();
    },
    get: async (key) => ok(stored.get(key) ?? null),
    remove: async (key) => {
      stored.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      ok([...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  return { blobs, stored, written, hooks };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.restoreAllMocks();
});

const isProof = (key: string): boolean => key.endsWith("/synced.json");

function process(
  placedRestore: PlacedRestore | null = PLACED,
  memory = memoryBlobs(),
  startedAt = START,
  timing: { checkpointSeconds?: number; snapshotSeconds?: number } = {},
) {
  const file = join(tempDir("kestrel-replication-synced-"), "live.db");
  const app = new DatabaseSync(file);
  cleanups.push(() => app.close());
  app.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const clock = { at: startedAt };
  const warnings: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const logger = {
    ...silentLogger,
    warn: (message: string, data?: Record<string, unknown>) => void warnings.push({ message, data }),
  };
  const repl: Replication = createReplicationSqlite(
    {
      file,
      prefix: PREFIX,
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 60,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: true,
      ...timing,
    },
    memory.blobs,
    () => clock.at,
    { checkIntervalMs: 60_000, logger, ...(placedRestore === null ? {} : { placedRestore }) },
  );
  let closed = false;
  const close = (): void => {
    if (!closed) repl.close();
    closed = true;
  };
  cleanups.push(close);
  if (placedRestore !== null) repl.restoreHandled();
  const insert = (): void => void app.prepare("INSERT INTO t (v) VALUES ('row')").run();
  const proof = async (): Promise<unknown> => {
    const generation = (await repl.status()).generation;
    const data = generation === null ? undefined : memory.stored.get(markerKey(PREFIX, generation, "synced"));
    return data === undefined ? null : JSON.parse(new TextDecoder().decode(data));
  };
  const proofs = (): number => memory.written.filter(isProof).length;
  return { ...memory, repl, clock, insert, proof, proofs, warnings, close };
}

const tookOf = async (run: ReturnType<typeof process>): Promise<number> =>
  Number(Reflect.get(Object(await run.proof()), "durationMs"));

describe("synced.json of a process that restored a placed generation", () => {
  it("is written at the end of every sync, also of one that ships nothing, and counts what the replica holds", async () => {
    const run = process();
    run.insert();
    expectOk(await run.repl.sync());
    expect(run.written.at(-1)).toSatisfy(isProof);
    for (let minute = 1; minute <= 4; minute++) {
      run.clock.at = START + minute * MINUTE;
      if (minute === 2) run.insert();
      const writtenBefore = run.written.length;
      expectOk(await run.repl.sync());
      expect(run.written.length).toBeGreaterThan(writtenBefore);
      expect(run.written.at(-1)).toSatisfy(isProof);
      const status = await run.repl.status();
      const listed = expectOk(await listReplica(run.blobs, PREFIX)).points.filter(
        (point) => point.generation === status.generation && point.kind === "wal",
      );
      expect(await run.proof()).toEqual({
        lineage: status.lineage,
        lastFrame: status.shippedFrames,
        segments: listed.length,
        at: run.clock.at,
        durationMs: await tookOf(run),
      });
    }
    expect(run.proofs()).toBe(5);
    expect([...run.stored.keys()].filter(isProof)).toHaveLength(1);
  });

  describe("the time the sync took", () => {
    const elapsing = (): { by: (ms: number) => void } => {
      const real = performance.now.bind(performance);
      let added = 0;
      vi.spyOn(performance, "now").mockImplementation(() => real() + added);
      return { by: (ms) => void (added += ms) };
    };

    it.each([
      ["a slow segment", ".wal", 1],
      ["a slow snapshot", "/snapshot.db", 1],
      ["a slow acknowledgement of the restore", "/applied.json", 0],
    ])("counts %s", async (_what, slow, before) => {
      const run = process(PLACED, memoryBlobs(), START, { snapshotSeconds: 60 });
      const elapse = elapsing();
      for (let sync = 0; sync < before; sync++) expectOk(await run.repl.sync());
      let waited = 0;
      run.hooks.onPut = (key) => {
        if (!key.endsWith(slow)) return;
        elapse.by(45_000);
        waited += 45_000;
      };
      run.clock.at += 2 * MINUTE;
      run.insert();
      expectOk(await run.repl.sync());
      expect(run.proofs()).toBe(before + 1);
      const took = await tookOf(run);
      expect(waited).toBeGreaterThan(0);
      expect(Number.isSafeInteger(took)).toBe(true);
      expect(took).toBeGreaterThanOrEqual(waited);
      expect(took).toBeLessThan(waited + 20_000);
    });

    it("is measured from the start of each sync, and not by the wall clock, which may be set while it runs", async () => {
      const run = process();
      const elapse = elapsing();
      expectOk(await run.repl.sync());
      elapse.by(MINUTE);
      run.hooks.onPut = (key) => {
        if (!key.endsWith(".wal")) return;
        elapse.by(30_000);
        run.clock.at -= HOUR;
      };
      run.insert();
      expectOk(await run.repl.sync());
      const took = await tookOf(run);
      expect(took).toBeGreaterThanOrEqual(30_000);
      expect(took).toBeLessThan(50_000);
    });
  });

  it("is no restore point", async () => {
    const run = process();
    run.insert();
    expectOk(await run.repl.sync());
    run.insert();
    expectOk(await run.repl.sync());
    expect(run.proofs()).toBe(2);
    expect(expectOk(await run.repl.points()).map((point) => point.kind)).toEqual(["snapshot", "wal"]);
  });

  it("is written after the acknowledgement of the restore, in the same sync", async () => {
    const run = process();
    expectOk(await run.repl.sync());
    const names = run.written.filter((key) => key.endsWith(".json")).map((key) => key.slice(key.lastIndexOf("/") + 1));
    expect(names).toEqual(["origin.json", "applied.json", "applied.json", "synced.json"]);
  });

  it("is not written any more once the process runs for 24 hours", async () => {
    const run = process();
    run.clock.at = START + 24 * HOUR - MINUTE;
    expectOk(await run.repl.sync());
    expect(run.proofs()).toBe(1);
    for (const after of [0, MINUTE, HOUR]) {
      run.clock.at = START + 24 * HOUR + after;
      run.insert();
      expectOk(await run.repl.sync());
    }
    expect(run.proofs()).toBe(1);
  });

  it("is never written by a process that restored no placed generation", async () => {
    const run = process(null);
    for (let minute = 0; minute < 3; minute++) {
      run.clock.at = START + minute * MINUTE;
      run.insert();
      expectOk(await run.repl.sync());
    }
    expect(run.proofs()).toBe(0);
  });

  it.each([
    ["the WAL segment", (key: string) => key.endsWith(".wal")],
    ["the checksum of the WAL segment", (key: string) => key.endsWith(".wal.sha256")],
  ])("keeps the content of the sync before when the store refuses %s", async (_what, refuses) => {
    const run = process();
    run.insert();
    expectOk(await run.repl.sync());
    const before = await run.proof();
    run.hooks.refuses = refuses;
    run.clock.at += MINUTE;
    run.insert();
    expectErr(await run.repl.sync(), "TRANSIENT");
    expect(run.proofs()).toBe(1);
    expect(await run.proof()).toEqual(before);
    run.hooks.refuses = () => false;
    expectOk(await run.repl.sync());
    expect(await run.proof()).not.toEqual(before);
  });

  it("is not written while the acknowledgement of the restore cannot be written", async () => {
    const run = process();
    run.hooks.refuses = (key) => key.endsWith("/applied.json");
    expectOk(await run.repl.sync());
    expect(run.proofs()).toBe(0);
    run.hooks.refuses = () => false;
    expectOk(await run.repl.sync());
    expect(run.proofs()).toBe(1);
  });

  function failCheckpoints(): { after: number } {
    const fault = { after: Number.POSITIVE_INFINITY };
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called only through apply, with the statement as this
    const original = StatementSync.prototype.get;
    vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
      this: StatementSync,
      ...args: Parameters<typeof original>
    ) {
      if (this.sourceSQL.includes("wal_checkpoint") && fault.after-- <= 0)
        throw Object.assign(new Error("database or disk is full"), { code: "ERR_SQLITE_ERROR", errcode: 13 });
      return original.apply(this, args);
    });
    return fault;
  }

  it.each([
    ["the log", 0, { checkpointSeconds: 60 }],
    ["the log for a snapshot that is due", 1, { checkpointSeconds: 3600, snapshotSeconds: 60 }],
  ])("is not written by a sync that could not write back %s", async (_what, passes, timing) => {
    const fault = failCheckpoints();
    const run = process(PLACED, memoryBlobs(), START, timing);
    run.insert();
    expectOk(await run.repl.sync());
    expect(run.proofs()).toBe(1);
    fault.after = passes;
    run.clock.at += 2 * MINUTE;
    run.insert();
    expectOk(await run.repl.sync());
    expect(run.repl.notes().map((note) => note.code)).toContain("write-back-failed");
    expect(run.proofs()).toBe(1);
    fault.after = Number.POSITIVE_INFINITY;
    run.clock.at += 2 * MINUTE;
    expectOk(await run.repl.sync());
    expect(run.proofs()).toBe(2);
  });

  it("is written by every sync while the store takes no snapshot, since the changes are in the replica all the same", async () => {
    const run = process();
    run.insert();
    expectOk(await run.repl.sync());
    run.hooks.refuses = (key) => key.endsWith("/snapshot.db");
    expectErr(await run.repl.snapshot(), "TRANSIENT");
    for (let minute = 1; minute <= 40; minute++) {
      run.clock.at = START + minute * MINUTE;
      run.insert();
      expectErr(await run.repl.sync(), "TRANSIENT");
      const status = await run.repl.status();
      expect(await run.proof()).toMatchObject({ lastFrame: status.shippedFrames, at: run.clock.at });
    }
    expect(run.proofs()).toBe(41);
    expect(run.repl.notes().map((note) => note.code)).toEqual(["snapshot-failed"]);
  });

  it("is not written while a snapshot that failed is not marked as given up, since a start could still take it", async () => {
    const run = process();
    run.insert();
    expectOk(await run.repl.sync());
    run.hooks.refuses = (key) => key.endsWith("/snapshot.db") || key.endsWith("/abandoned.json");
    expectErr(await run.repl.snapshot(), "TRANSIENT");
    for (let minute = 1; minute <= 3; minute++) {
      run.clock.at = START + minute * MINUTE;
      expectErr(await run.repl.sync(), "TRANSIENT");
    }
    expect(run.proofs()).toBe(1);
  });

  it("is not written by a sync of a process that is stopping, whose seal says the same", async () => {
    const run = process();
    run.insert();
    expectOk(await run.repl.sync());
    run.repl.quiesce();
    run.insert();
    expectOk(await run.repl.sync());
    expect(run.proofs()).toBe(1);
    expectOk(await run.repl.seal());
    expect(run.proofs()).toBe(1);
  });

  it("leaves the sync successful when only it cannot be written, and warns once until it can be written again", async () => {
    const run = process();
    run.hooks.refuses = isProof;
    for (let minute = 0; minute < 5; minute++) {
      run.clock.at = START + minute * MINUTE;
      expectOk(await run.repl.sync());
      expect((await run.repl.status()).lastSyncAt).toBe(run.clock.at);
    }
    expect(run.repl.health()).toEqual({ ok: true });
    expect(run.warnings).toHaveLength(1);
    expect(run.warnings[0]?.message).toBe(
      "replication/sqlite: could not write synced.json, which shows that the replica is current; the sync shipped every change all the same, and an automatic rollback will be held when nothing else reached the replica lately",
    );
    expect(JSON.stringify(run.warnings[0]?.data)).toContain("the store answered 503");
    run.hooks.refuses = () => false;
    expectOk(await run.repl.sync());
    expect(run.warnings).toHaveLength(1);
    run.hooks.refuses = isProof;
    expectOk(await run.repl.sync());
    expectOk(await run.repl.sync());
    expect(run.warnings).toHaveLength(2);
  });

  it("goes with its generation once that is past the retention, also when it is all that is left of it", async () => {
    const memory = memoryBlobs();
    const first = process(PLACED, memory);
    first.insert();
    expectOk(await first.repl.sync());
    const left = [...memory.stored.keys()].filter(isProof);
    expect(left).toHaveLength(1);
    first.close();
    const alone = markerKey(PREFIX, "20251220T000000Z-0123456789ab0123456789ab0123456789abcdef0123", "synced");
    memory.stored.set(alone, new TextEncoder().encode("{}"));
    const second = process(null, memory, START + 24 * HOUR);
    for (const days of [1, 2, 3, 4, 5]) {
      second.clock.at = START + days * 24 * HOUR;
      second.insert();
      expectOk(await second.repl.sync());
    }
    expect([...memory.stored.keys()].filter(isProof)).toEqual([]);
    const generation = left[0]?.split("/")[2] ?? "";
    expect([...memory.stored.keys()].filter((key) => key.includes(generation))).toEqual([]);
  });
});
