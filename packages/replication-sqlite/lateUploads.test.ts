import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, listReplica, restoreFromBlobs, type Replication } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const START = Date.UTC(2026, 0, 1);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Put = Blobstore["put"];
const timedOut = (key: string) =>
  err(
    storageFailure(`upload of ${key} got no answer`, Object.assign(new Error("timed out"), { name: "TimeoutError" })),
  );

function bucket() {
  const store = createFakeBlobstore();
  const keep: Put = store.put.bind(store);
  const fault: { put: Put | null } = { put: null };
  const blobs: Blobstore = {
    put: (...args) => (fault.put ?? keep)(...args),
    get: store.get.bind(store),
    remove: store.remove.bind(store),
    list: store.list.bind(store),
    move: store.move.bind(store),
  };
  const held: Array<() => Promise<unknown>> = [];
  return {
    store,
    blobs,
    fault,
    keep,
    holdBack(suffix: string): void {
      fault.put = async (key, data, options) => {
        if (!key.endsWith(suffix)) return keep(key, data, options);
        const sent = new Uint8Array(data);
        held.push(() => keep(key, sent, options));
        return timedOut(key);
      };
    },
    answer(): void {
      fault.put = null;
    },
    async arrive(): Promise<void> {
      for (const land of held.splice(0)) await land();
    },
    keys: async (suffix: string): Promise<string[]> =>
      expectOk(await store.list("replica/"))
        .map((blob) => blob.key)
        .filter((key) => key.endsWith(suffix))
        .sort(),
  };
}

type Bucket = ReturnType<typeof bucket>;

function site(shared: Bucket = bucket(), startAt = START, options: { snapshotSeconds?: number } = {}) {
  const dir = tempDir("kestrel-repl-late-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const clock = { t: startAt };
  const warnings: string[] = [];
  const line = (message: string): void => void warnings.push(message);
  const logger: Logger = { step: () => {}, info: () => {}, warn: line, error: line };
  const repl: Replication = createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 1 << 30,
      checkpointSeconds: 86_400,
      snapshotSeconds: options.snapshotSeconds ?? 86_400,
      retentionSeconds: 2 * 86_400,
      restoreOnStart: true,
    },
    shared.blobs,
    () => clock.t,
    { checkIntervalMs: 3_600_000, logger },
  );
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    repl.close();
    app.close();
  };
  closers.push(close);
  const save = (v: string): void => void app.prepare("INSERT OR REPLACE INTO t (id, v) VALUES (1, ?)").run(v);
  return { repl, clock, save, warnings, close, shared };
}

async function startOnEmptyDisk({ store }: Bucket, warnings: string[] = []): Promise<string> {
  const dir = tempDir("kestrel-repl-late-start-");
  dirs.push(dir);
  const file = join(dir, "fresh.db");
  try {
    const instance = await module.setup(configSchema.parse({ siteId: "test-site", file }), {
      get: <T>(contract: { name: string }): T => {
        if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for ${contract.name}`);
        return boundaryCast<T>(store, "host");
      },
      find: () => undefined,
      logger: { ...silentLogger, warn: (message) => void warnings.push(message) },
      root: dir,
      eventTriggers: [],
    });
    const found = valueIn(file);
    await module.teardown?.(instance);
    return found;
  } catch (cause) {
    return `start refused: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
}

function valueIn(file: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return String(db.prepare("SELECT v FROM t WHERE id = 1").get()?.["v"]);
  } finally {
    db.close();
  }
}

const generationOf = (key: string | undefined): string => key?.split("/")[2] ?? "";

describe("replication/sqlite snapshot upload that failed without an answer", () => {
  it.each(["before", "after"] as const)(
    "leaves a replica a start restores in full when the store keeps the snapshot %s its key was removed",
    async (arrives) => {
      const s = site();
      s.save("first");
      expectOk(await s.repl.sync());
      s.clock.t += MINUTE;
      s.save("second");
      s.shared.holdBack("/snapshot.db");
      const remove = s.shared.blobs.remove.bind(s.shared.blobs);
      s.shared.blobs.remove = async (key) => {
        if (arrives === "before") await s.shared.arrive();
        return remove(key);
      };
      expectErr(await s.repl.snapshot(), "TRANSIENT");
      s.shared.answer();
      await s.shared.arrive();
      for (let hour = 1; hour <= 20; hour++) {
        s.clock.t += HOUR;
        s.save(`hour ${hour}`);
        expectOk(await s.repl.sync());
      }
      expectOk(await s.repl.seal());
      expect(await startOnEmptyDisk(s.shared)).toBe("hour 20");
      expect(s.warnings).toEqual([]);
    },
  );

  it("does not hide the changes shipped after it while no later snapshot could be uploaded", async () => {
    const s = site();
    s.save("first");
    const first = expectOk(await s.repl.sync()).generation;
    s.shared.holdBack("/snapshot.db");
    for (const value of ["second", "third", "fourth"]) {
      s.clock.t += 2 * MINUTE;
      s.save(value);
      if (value === "second") expectErr(await s.repl.snapshot(), "TRANSIENT");
      else expectErr(await s.repl.sync(), "TRANSIENT");
    }
    await s.shared.arrive();
    s.close();
    expect(await s.shared.keys("/snapshot.db")).toHaveLength(4);
    expect(expectOk(await listReplica(s.shared.store, "replica/")).points.map((point) => point.generation)).toEqual(
      expectOk(await listReplica(s.shared.store, "replica/")).points.map(() => first),
    );
    expect(await startOnEmptyDisk(s.shared)).toBe("fourth");
  });

  it("is followed by a generation whose name sorts after it at the next sync, so a reader that goes by the names alone takes that one", async () => {
    const s = site();
    s.save("first");
    const first = expectOk(await s.repl.sync()).generation;
    s.clock.t += MINUTE;
    s.save("second");
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.snapshot(), "TRANSIENT");
    s.shared.answer();
    s.clock.t += MINUTE;
    s.save("third");
    const next = expectOk(await s.repl.sync()).generation;
    expect(next).not.toBe(first);
    await s.shared.arrive();
    const snapshots = (await s.shared.keys("/snapshot.db")).map(generationOf);
    expect(snapshots).toHaveLength(3);
    expect(snapshots.at(-1)).toBe(next);
    s.clock.t += MINUTE;
    expect(expectOk(await s.repl.sync()).generation).toBe(next);
  });

  it.each(["marked as given up", "left by a process that ended"])(
    "stays older than the first generation of the next process, whose clock is an hour behind, when it was %s",
    async (how) => {
      const before = site();
      before.save("first");
      expectOk(await before.repl.sync());
      before.clock.t += MINUTE;
      before.save("second");
      before.shared.holdBack("/snapshot.db");
      if (how !== "marked as given up") {
        const held = before.shared.fault.put;
        before.shared.fault.put = async (key, data, options) => {
          if (key.endsWith("/abandoned.json")) return timedOut(key);
          return held === null ? timedOut(key) : held(key, data, options);
        };
      }
      expectErr(await before.repl.snapshot(), "TRANSIENT");
      before.close();
      before.shared.answer();

      const after = site(before.shared, START - HOUR);
      after.save("third");
      const generation = expectOk(await after.repl.sync()).generation;
      await before.shared.arrive();
      expect((await before.shared.keys("/snapshot.db")).map(generationOf).at(-1)).toBe(generation);
      expect(await startOnEmptyDisk(before.shared)).toBe("third");
    },
  );

  it("is removed again by the next listing for the retention and never listed as a restore point", async () => {
    const s = site();
    s.save("first");
    expectOk(await s.repl.sync());
    s.clock.t += MINUTE;
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.snapshot(), "TRANSIENT");
    s.shared.answer();
    s.clock.t += MINUTE;
    expectOk(await s.repl.sync());
    await s.shared.arrive();
    expect(await s.shared.keys("/snapshot.db")).toHaveLength(3);
    const late = generationOf((await s.shared.keys("/abandoned.json"))[0]);
    s.clock.t += 6 * MINUTE;
    expect(expectOk(await s.repl.points()).map((point) => point.generation)).not.toContain(late);
    expect(expectOk(await s.repl.sync())).toMatchObject({ pruned: 1 });
    expect((await s.shared.keys("/snapshot.db")).map(generationOf)).not.toContain(late);
    expect(await s.shared.keys("/snapshot.db")).toHaveLength(2);
    expect(expectOk(await s.repl.points()).map((point) => point.generation)).not.toContain(late);
  });

  it("lets no frame be shipped until it is marked as given up, and a start until then takes the snapshot when it arrives", async () => {
    const s = site();
    s.save("first");
    expectOk(await s.repl.sync());
    s.clock.t += MINUTE;
    s.save("second");
    s.shared.fault.put = async (key, data, options) => {
      if (key.endsWith("/snapshot.db")) await s.shared.keep(key, data, options);
      return key.endsWith("/snapshot.db") || key.endsWith("/abandoned.json")
        ? timedOut(key)
        : s.shared.keep(key, data, options);
    };
    expectErr(await s.repl.snapshot(), "TRANSIENT");
    const shipped = await s.shared.keys(".wal");
    s.clock.t += MINUTE;
    s.save("third");
    expect(expectErr(await s.repl.sync(), "TRANSIENT").message).toContain("still to be marked as given up");
    expect(await s.shared.keys(".wal")).toEqual(shipped);
    expect(await startOnEmptyDisk(s.shared)).toBe("second");
    s.shared.answer();
    expectOk(await s.repl.sync());
    expect(await startOnEmptyDisk(s.shared)).toBe("third");
  });

  it("needs no mark when its checksum could not be written, since the snapshot was never sent", async () => {
    const s = site();
    s.save("first");
    const first = expectOk(await s.repl.sync()).generation;
    s.clock.t += MINUTE;
    s.shared.holdBack("/snapshot.db.sha256");
    expectErr(await s.repl.snapshot(), "TRANSIENT");
    s.shared.answer();
    expect(await s.shared.keys("/abandoned.json")).toEqual([]);
    s.save("second");
    expect(expectOk(await s.repl.sync()).generation).toBe(first);
    expect(await startOnEmptyDisk(s.shared)).toBe("second");
  });

  it("does not bring a snapshot over the newer generation of another process forward", async () => {
    const s = site();
    s.save("first");
    const first = expectOk(await s.repl.sync()).generation;
    s.clock.t += MINUTE;
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.snapshot(), "TRANSIENT");
    s.shared.answer();
    const other = site(s.shared, s.clock.t + MINUTE);
    other.save("other");
    const newer = expectOk(await other.repl.sync()).generation;
    for (let minute = 0; minute < 3; minute++) {
      s.clock.t += MINUTE;
      s.save(`minute ${minute}`);
      expect(expectOk(await s.repl.sync()).generation).toBe(first);
    }
    expect((await s.shared.keys("/snapshot.db")).map(generationOf)).toEqual([first, newer]);
  });
});

describe("replication/sqlite first snapshot into an empty replica that failed without an answer", () => {
  it("is what a start on an empty disk restores when it arrives after its process ended", async () => {
    const s = site();
    s.save("first");
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.sync(), "TRANSIENT");
    s.close();
    await s.shared.arrive();
    expect(await startOnEmptyDisk(s.shared)).toBe("first");
  });

  it("gives way to the next one, whichever arrives first, and is removed once that one is stored", async () => {
    const s = site();
    s.save("first");
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.sync(), "TRANSIENT");
    s.clock.t -= HOUR;
    s.save("second");
    expectErr(await s.repl.sync(), "TRANSIENT");
    await s.shared.arrive();
    expect(await startOnEmptyDisk(s.shared)).toBe("second");
    s.shared.answer();
    s.save("third");
    const generation = expectOk(await s.repl.sync()).generation;
    expect((await s.shared.keys("/snapshot.db")).map(generationOf)).toEqual([generation]);
    expect(await startOnEmptyDisk(s.shared)).toBe("third");
  });

  it("is kept once, however many of them the store took without an answer", async () => {
    const s = site();
    s.save("first");
    s.shared.fault.put = async (key, data, options) => {
      const stored = await s.shared.keep(key, data, options);
      return key.endsWith("/snapshot.db") ? timedOut(key) : stored;
    };
    for (let attempt = 0; attempt < 6; attempt++) {
      s.clock.t += MINUTE;
      expectErr(await s.repl.sync(), "TRANSIENT");
      expect((await s.shared.keys("/snapshot.db")).length).toBeLessThanOrEqual(2);
    }
  });

  it("lets a start that finds only its traces begin with an empty database, with a warning", async () => {
    const s = site();
    s.save("first");
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.sync(), "TRANSIENT");
    s.close();
    const warnings: string[] = [];
    expect(await startOnEmptyDisk(s.shared, warnings)).not.toBe("first");
    expect(warnings).toContainEqual(expect.stringContaining("only what an upload leaves that failed"));
  });

  it("leaves no checksum behind once a later generation is older than the retention", async () => {
    const s = site();
    s.save("first");
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.sync(), "TRANSIENT");
    s.shared.answer();
    for (let hour = 0; hour < 76; hour++) {
      s.clock.t += HOUR;
      expectOk(await s.repl.sync());
    }
    expect((await s.shared.keys("/snapshot.db.sha256")).map(generationOf)).toEqual(
      (await s.shared.keys("/snapshot.db")).map(generationOf),
    );
  });
});

describe("replication/sqlite retention beside a generation without a snapshot", () => {
  it("does not raise the name of a generation past a placement that shows only its checksum yet", async () => {
    const s = site();
    const placed = "20260101T010000Z";
    expectOk(await s.shared.store.put(`replica/gen/${placed}/snapshot.db.sha256`, new TextEncoder().encode("{}")));
    s.save("first");
    expect(expectOk(await s.repl.sync()).generation < placed).toBe(true);
  });

  it.each(["abandoned", "origin"])(
    "keeps the only generation a start can restore when a newer one holds %s.json alone",
    async (marker) => {
      const s = site(bucket(), START, { snapshotSeconds: 30 * 86_400 });
      s.save("first");
      const first = expectOk(await s.repl.sync()).generation;
      s.clock.t += MINUTE;
      const order = (START + MINUTE).toString(16).padStart(12, "0");
      expectOk(
        await s.shared.store.put(
          `replica/gen/20260101T000100Z-${order}${order}${"0".repeat(20)}/${marker}.json`,
          new TextEncoder().encode("{}"),
        ),
      );
      for (let day = 1; day <= 4; day++) {
        s.clock.t += 86_400_000;
        expectOk(await s.repl.sync());
      }
      expect((await s.shared.keys("/snapshot.db")).map(generationOf)).toEqual([first]);
      expect(await startOnEmptyDisk(s.shared)).toBe("first");
    },
  );

  it("removes what is left of an abandoned generation once a later one is older than the retention", async () => {
    const s = site();
    s.save("first");
    expectOk(await s.repl.sync());
    s.clock.t += MINUTE;
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.snapshot(), "TRANSIENT");
    s.shared.answer();
    s.clock.t += MINUTE;
    expectOk(await s.repl.sync());
    expect(await s.shared.keys("/abandoned.json")).toHaveLength(1);
    for (let hour = 0; hour < 76; hour++) {
      s.clock.t += HOUR;
      expectOk(await s.repl.sync());
    }
    expect(await s.shared.keys("/abandoned.json")).toEqual([]);
    await s.shared.arrive();
    const late = (await s.shared.keys("/snapshot.db"))[0];
    s.save("last");
    s.clock.t += 6 * MINUTE;
    expectOk(await s.repl.sync());
    expect(await s.shared.keys("/snapshot.db")).not.toContain(late);
    expect(await startOnEmptyDisk(s.shared)).toBe("last");
  });
});

describe("replication/sqlite segment upload that failed without an answer", () => {
  const retried = async (
    nextAfterMs: number,
    second: "fails" | "arrives",
    first: "at once" | "after the next one" = "at once",
  ): Promise<string> => {
    const s = site();
    s.save("first");
    expectOk(await s.repl.sync());
    s.clock.t += MINUTE;
    s.save("second");
    s.shared.holdBack(".wal");
    expectErr(await s.repl.sync(), "TRANSIENT");
    if (first === "at once") await s.shared.arrive();
    s.clock.t += nextAfterMs;
    s.save("third");
    if (second === "arrives") s.shared.answer();
    else
      s.shared.fault.put = async (key, data, options) =>
        key.endsWith(".wal") ? timedOut(key) : s.shared.keep(key, data, options);
    expect((await s.repl.sync()).ok).toBe(second === "arrives");
    s.shared.answer();
    await s.shared.arrive();
    s.clock.t += MINUTE;
    expectOk(await s.repl.sync());
    expectOk(await s.repl.seal());
    return startOnEmptyDisk(s.shared);
  };

  it.each([
    ["a second later and fails", 1_000, "fails"],
    ["in the same second and fails", 300, "fails"],
    ["in the same second and arrives", 300, "arrives"],
    ["after the clock was set back", -2_000, "arrives"],
    ["after the clock was set back by a day", -86_400_000, "arrives"],
  ] as const)("keeps the newer change when the next upload comes %s", async (_when, nextAfterMs, second) => {
    expect(await retried(nextAfterMs, second)).toBe("third");
    expect(await retried(nextAfterMs, second, "after the next one")).toBe("third");
  });

  it("stamps only the repetition of a segment after the clock, so a clock that ran ahead for one sync moves no later segment", async () => {
    const s = site();
    s.save("first");
    expectOk(await s.repl.sync());
    s.clock.t += 86_400_000;
    s.save("ahead");
    expectOk(await s.repl.sync());
    s.clock.t -= 86_400_000;
    const expected: number[] = [s.clock.t + 86_400_000];
    for (const text of ["wanted", "after"]) {
      s.clock.t += MINUTE;
      s.save(text);
      expectOk(await s.repl.sync());
      expected.push(s.clock.t);
    }
    s.clock.t += MINUTE;
    expectOk(await s.repl.snapshot());
    s.save("next generation");
    expectOk(await s.repl.sync());
    expected.push(s.clock.t);
    const times = expectOk(await listReplica(s.shared.store, "replica/"))
      .points.filter((point) => point.kind === "wal")
      .map((point) => point.at);
    expect(times.slice(-4)).toEqual(expected);
  });

  it("restores the state of a time after a clock that stood still or ran backwards has gone on", async () => {
    for (const stepMs of [0, -7_000]) {
      const s = site();
      s.save("first");
      expectOk(await s.repl.sync());
      for (let round = 0; round < 90; round++) {
        s.clock.t += stepMs;
        s.save(`round ${round}`);
        expectOk(await s.repl.sync());
      }
      s.clock.t = START + MINUTE;
      s.save("wanted");
      expectOk(await s.repl.sync());
      s.clock.t += MINUTE;
      s.save("after");
      expectOk(await s.repl.sync());
      const dir = tempDir("kestrel-repl-late-at-");
      dirs.push(dir);
      const file = join(dir, "at.db");
      expectOk(await restoreFromBlobs(s.shared.store, "replica/", { at: START + MINUTE + 1_000 }, file));
      expect(valueIn(file)).toBe("wanted");
    }
  });
});

describe("replication/sqlite start beside a snapshot without a checksum that an older release gave up", () => {
  const replicaWith = async (segmentAfterMs: number) => {
    const s = site();
    s.save("first");
    const first = expectOk(await s.repl.sync()).generation;
    s.clock.t += MINUTE;
    const order = s.clock.t.toString(16).padStart(12, "0");
    const given = `20260101T000100Z-${order}${order}${"0".repeat(20)}`;
    const image = expectOk(await s.shared.store.get(`replica/gen/${first}/snapshot.db`));
    expectOk(await s.shared.store.put(`replica/gen/${given}/snapshot.db`, image ?? new Uint8Array()));
    s.clock.t += segmentAfterMs;
    s.save("second");
    expectOk(await s.repl.sync());
    s.close();
    return { shared: s.shared, first, given };
  };

  it("names the generation that went on after it, which starts once the snapshot is moved away", async () => {
    const { shared, first, given } = await replicaWith(MINUTE);
    const refused = await startOnEmptyDisk(shared);
    expect(refused).toContain(`generation ${first} before it holds changes saved after this snapshot`);
    expect(refused).toContain(`move replica/gen/${given}/ out of replica/gen/`);
    expectOk(await shared.store.remove(`replica/gen/${given}/snapshot.db`));
    expect(await startOnEmptyDisk(shared)).toBe("second");
  });

  it("does not claim that when nothing in the generation before it is later", async () => {
    const { shared, given } = await replicaWith(-30_000);
    const refused = await startOnEmptyDisk(shared);
    expect(refused).toContain(`replica/gen/${given}/snapshot.db has no checksum`);
    expect(refused).not.toContain("changes saved after this snapshot");
  });
});

describe("replication/sqlite restore to a time beside a snapshot that was given up", () => {
  it("rebuilds the state of that time from the generation that went on", async () => {
    const s = site();
    s.save("first");
    expectOk(await s.repl.sync());
    s.clock.t += MINUTE;
    s.save("second");
    s.shared.holdBack("/snapshot.db");
    expectErr(await s.repl.snapshot(), "TRANSIENT");
    s.clock.t += MINUTE;
    s.save("third");
    expectErr(await s.repl.sync(), "TRANSIENT");
    const wanted = s.clock.t;
    s.shared.answer();
    s.clock.t += 2 * MINUTE;
    s.save("fourth");
    expectOk(await s.repl.sync());
    await s.shared.arrive();
    const dir = tempDir("kestrel-repl-late-at-");
    dirs.push(dir);
    const out = join(dir, "out.db");
    expectOk(await restoreFromBlobs(s.shared.store, "replica/", { at: wanted }, out));
    expect(valueIn(out)).toBe("third");
  });
});
