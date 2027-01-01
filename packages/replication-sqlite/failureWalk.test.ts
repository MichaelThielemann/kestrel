import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import {
  describeFindings,
  walkFailures,
  type WalkFinding,
  type WalkReport,
} from "@michaelthielemann/kestrel-contracts/testing/failureWalk";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { FaultKind, StoreFaults } from "@michaelthielemann/kestrel-contracts/testing/storeFaults";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createReplicationSqlite, listSealedReplica, restoreFromBlobs, type Replication } from "./impl.ts";

const PREFIX = "replica/";
const SYNCS = 6;
const STARTS_A_GENERATION = [2, 5];

function site(faults: StoreFaults) {
  const dir = tempDir("replication-walk-");
  const file = join(dir, "live.db");
  const store = createFakeBlobstore();
  const clock = { t: Date.UTC(2026, 0, 1) };
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const start = (blobs: Blobstore): Replication =>
    createReplicationSqlite(
      {
        file,
        prefix: PREFIX,
        checkpointBytes: 1 << 30,
        checkpointSeconds: 60,
        snapshotSeconds: 300,
        retentionSeconds: 60,
        restoreOnStart: true,
      },
      blobs,
      () => clock.t,
      { checkIntervalMs: 3_600_000 },
    );
  const s = { running: start(faults.blobstore(store)), covered: 0, sealed: false, early: [] as string[] };
  let copies = 0;

  const rows = (): number => Number(app.prepare("SELECT count(*) AS n FROM t").get()?.["n"]);
  const insert = (): void => void app.prepare("INSERT INTO t (v) VALUES (?)").run("x".repeat(3000));
  const restored = async (): Promise<Result<number, string>> => {
    const { listing, gaps, missing } = expectOk(await listSealedReplica(store, PREFIX, { attempts: 1 }));
    if (gaps.length + missing > 0) return err(`${gaps.length} gaps and ${missing} missing segments`);
    const out = join(dir, `restored-${copies++}.db`);
    const written = await restoreFromBlobs(store, PREFIX, {}, out, listing.points, listing.sizes);
    if (isErr(written)) return err(written.error.message);
    const copy = new DatabaseSync(out, { readOnly: true });
    try {
      return ok(Number(copy.prepare("SELECT count(*) AS n FROM t").get()?.["n"]));
    } finally {
      copy.close();
    }
  };
  const broken = async (): Promise<string[]> => {
    if (s.covered === 0) return [];
    const held = await restored();
    if (isErr(held)) return [`a start on an empty disk is refused: ${held.error}`];
    return held.value < s.covered ? ["a start on an empty disk restores fewer rows than were synced"] : [];
  };
  const note = async (when: string): Promise<void> => {
    for (const problem of await broken()) s.early.push(`after ${when} ${problem}`);
  };
  const shipping = async <T, E>(ship: () => Promise<Result<T, E>>): Promise<Result<T, E>> => {
    const before = rows();
    const shipped = await ship();
    if (!isErr(shipped)) s.covered = before;
    return shipped;
  };
  return {
    s,
    clock,
    insert,
    note,
    problems: async () => [...s.early, ...(await broken())],
    sync: () => shipping(() => s.running.sync()),
    seal: async () => {
      const sealed = await shipping(() => s.running.seal());
      s.sealed = !isErr(sealed);
      return sealed;
    },
    restart: (): void => {
      s.running.close();
      s.running = start(store);
      s.sealed = false;
    },
    close: (): void => {
      s.running.close();
      app.close();
    },
  };
}

type Site = ReturnType<typeof site>;

async function repair({ clock, restart, sync, insert, seal, s, note }: Site, { dead }: { dead: boolean }) {
  if (dead) await note("the process ended");
  if (dead || s.sealed) restart();
  clock.t += 60_000;
  await sync();
  await note("the next sync");
  insert();
  await seal();
}

function walkSyncs(kinds: readonly FaultKind[], stepMs: number, landing?: "within the run"): Promise<WalkReport> {
  return walkFailures({
    kinds,
    setUp: async (faults) => ({ ...site(faults), land: () => faults.land() }),
    operation: async ({ clock, sync, insert, note, land }) => {
      let last: Result<unknown, unknown> = ok();
      for (let i = 0; i < SYNCS; i++) {
        insert();
        last = await sync();
        if (landing !== undefined) await land();
        await note(`sync ${i + 1}`);
        clock.t += STARTS_A_GENERATION.includes(i + 1) ? 301_000 : stepMs;
      }
      return last;
    },
    repair,
    problems: ({ problems }) => problems(),
    tearDown: async ({ close }) => close(),
  });
}

describe("replication/sqlite: each call to the blob store fails once in a run of syncs", () => {
  it("the run takes snapshots, ships segments and removes a generation past its retention", async () => {
    const { calls } = await walkSyncs([], 1_000);
    const made = (method: string, suffix: string) =>
      calls.filter((call) => call.method === method && call.target.endsWith(suffix)).length;
    expect([made("put", "/snapshot.db"), made("put", ".wal"), made("remove", "/snapshot.db")]).toEqual([3, 5, 1]);
  });

  it.each(["refused", "kept", "dead", "late"] as const)(
    "a start on an empty disk restores every synced row: %s",
    async (kind) => {
      expect(describeFindings((await walkSyncs([kind], 1_000)).findings)).toEqual([]);
    },
  );

  it.each(["refused", "kept", "dead"] as const)(
    "a start on an empty disk restores every synced row, with syncs within one second: %s",
    async (kind) => {
      expect(describeFindings((await walkSyncs([kind], 0)).findings)).toEqual([]);
    },
  );

  describe("an upload that completes right after the sync that gave it up", () => {
    const walked = walkSyncs(["late"], 1_000, "within the run");
    const isSnapshot = ({ call }: WalkFinding) => call.method === "put" && call.target.endsWith("/snapshot.db");

    it("leaves every synced row restorable when it is a segment, a checksum or a marker", async () => {
      expect(describeFindings((await walked).findings.filter((finding) => !isSnapshot(finding)))).toEqual([]);
    });

    it.fails("leaves every synced row restorable when it is a snapshot", async () => {
      expect(describeFindings((await walked).findings.filter(isSnapshot))).toEqual([]);
    });
  });
});

describe("replication/sqlite: each call to the blob store fails once in the seal at shutdown", () => {
  it.each(["refused", "kept", "dead", "late"] as const)(
    "a start on an empty disk restores every synced row, before and after the next start: %s",
    async (kind) => {
      const { calls, findings } = await walkFailures({
        kinds: [kind],
        setUp: async (faults) => {
          const running = site(faults);
          for (let i = 0; i < 2; i++) {
            running.insert();
            expectOk(await running.sync());
            running.clock.t += 1_000;
          }
          running.insert();
          return running;
        },
        operation: ({ seal }) => seal(),
        repair: async (stopped) => {
          await stopped.note("the shutdown");
          stopped.restart();
          await repair(stopped, { dead: false });
        },
        problems: ({ problems }) => problems(),
        tearDown: async ({ close }) => close(),
      });
      expect(describeFindings(findings)).toEqual([]);
      expect(calls.map(({ target }) => target.split("/").at(-1))).toContain("sealed.json");
    },
  );
});
