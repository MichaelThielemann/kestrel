import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, listSealedReplica, restoreFromBlobs } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PREFIX = "replica/";
const MINUTE = 60_000;

type Fault = "refused" | "kept" | "late" | "behind" | "ended" | "ended late";

const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const never = <T>(): Promise<T> => new Promise<T>(() => {});

function storeOver(content: Map<string, Uint8Array>): Blobstore {
  return {
    put: (key, data) => Promise.resolve(ok(void content.set(key, new Uint8Array(data)))),
    get: (key) => Promise.resolve(ok(content.get(key) ?? null)),
    remove: (key) => Promise.resolve(ok(void content.delete(key))),
    move: () => Promise.reject(new Error("the replica moves nothing")),
    list: (prefix) =>
      Promise.resolve(
        ok(
          [...content].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
        ),
      ),
  };
}

function site(faults: ReadonlyMap<number, Fault> = new Map()) {
  const dir = tempDir("kestrel-repl-walk-");
  dirs.push(dir);
  const content = new Map<string, Uint8Array>();
  const store = storeOver(content);
  const calls: string[] = [];
  const open: Array<[string, Uint8Array]> = [];
  const behind = new Map<string, Uint8Array>();
  let ended = false;
  const through = async <T>(
    name: string,
    key: string,
    real: () => Promise<Result<T, BlobstoreError>>,
    data?: Uint8Array,
  ): Promise<Result<T, BlobstoreError>> => {
    if (ended) return never();
    calls.push(`${name} ${key}`);
    const fault = faults.get(calls.length);
    if (fault === undefined) return real();
    if (fault === "kept") await real();
    if (data !== undefined && (fault === "late" || fault === "ended late")) open.push([key, new Uint8Array(data)]);
    if (data !== undefined && fault === "behind") behind.set(key, new Uint8Array(data));
    if (fault === "ended" || fault === "ended late") {
      ended = true;
      return never();
    }
    return err(failure("TRANSIENT", `call ${calls.length} failed`));
  };
  const blobs: Blobstore = {
    put: (key, data, options) => through("put", key, () => store.put(key, data, options), data),
    get: (key) => through("get", key, () => store.get(key)),
    remove: async (key) => {
      const removed = await through("remove", key, () => store.remove(key));
      const arriving = behind.get(key);
      if (arriving !== undefined) content.set(key, arriving);
      behind.delete(key);
      return removed;
    },
    list: (prefix) => through("list", prefix, () => store.list(prefix)),
    move: store.move.bind(store),
  };
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const clock = { t: Date.UTC(2026, 0, 1) };
  const start = () => {
    const replication = createReplicationSqlite(
      {
        file,
        prefix: PREFIX,
        checkpointBytes: 1 << 30,
        checkpointSeconds: 60,
        snapshotSeconds: 300,
        retentionSeconds: 3600,
        restoreOnStart: true,
      },
      blobs,
      () => clock.t,
      { checkIntervalMs: 3_600_000 },
    );
    let closed = false;
    const close = (): void => {
      if (!closed) replication.close();
      closed = true;
    };
    closers.push(close);
    return { replication, close };
  };
  let process = start();
  closers.push(() => app.close());
  const rowsIn = (db: DatabaseSync): number => Number(db.prepare("SELECT count(*) AS n FROM t").get()?.["n"]);

  const restoredFrom = async (held: Map<string, Uint8Array>): Promise<string> => {
    const from = storeOver(held);
    const listed = await listSealedReplica(from, PREFIX, { attempts: 1 });
    if (isErr(listed)) return listed.error.message;
    const { listing, gaps, missing } = listed.value;
    if (gaps.length + missing > 0) return `refused: gaps ${gaps.join(",")} missing ${missing}`;
    const out = join(dir, "restored.db");
    const result = await restoreFromBlobs(from, PREFIX, {}, out, listing.points, listing.sizes);
    if (isErr(result)) return `refused: ${result.error.code} ${result.error.message}`;
    const copy = new DatabaseSync(out, { readOnly: true });
    try {
      return String(rowsIn(copy));
    } finally {
      copy.close();
    }
  };

  return {
    calls,
    clock,
    sync: () => process.replication.sync(),
    seal: () => process.replication.seal(),
    rows: () => rowsIn(app),
    insert: () => void app.prepare("INSERT INTO t (v) VALUES (?)").run("x".repeat(3000)),
    ended: () => ended,
    restored: async (): Promise<string[]> => {
      const now = await restoredFrom(new Map(content));
      return open.length === 0 ? [now] : [now, await restoredFrom(new Map([...content, ...open]))];
    },
    newestByName: (): string | undefined =>
      [...new Map([...content, ...open]).keys()]
        .filter((key) => key.endsWith("/snapshot.db"))
        .map((key) => key.split("/")[2] ?? "")
        .sort()
        .at(-1),
    startAgain: (): void => {
      process.close();
      ended = false;
      process = start();
    },
  };
}

type Site = ReturnType<typeof site>;

const settled = async <T>(s: Site, task: Promise<T>): Promise<T | "ended"> => {
  void task.catch(() => undefined);
  for (;;) {
    const won = await Promise.race([task, new Promise<"tick">((resolve) => setTimeout(() => resolve("tick"), 2))]);
    if (won !== "tick") return won;
    if (s.ended()) return "ended";
  }
};

const not = (found: readonly string[], rows: number): boolean => found.some((answer) => answer !== String(rows));

async function syncAndCheck(s: Site, wrong: string[]): Promise<"ended" | "ok" | "failed"> {
  const before = s.rows();
  const synced = await settled(s, s.sync());
  if (synced === "ended") return "ended";
  if (isErr(synced)) return "failed";
  const found = await s.restored();
  if (not(found, before)) wrong.push(`sync answered ok with ${before} rows, a start restores ${found.join(" or ")}`);
  if (s.newestByName() !== synced.value.generation) wrong.push("sync answered ok beside a later snapshot it gave up");
  return "ok";
}

async function problemsOfRun(s: Site): Promise<string[]> {
  const wrong: string[] = [];
  let covered = 0;
  for (let i = 0; i < 6 && !s.ended(); i++) {
    s.insert();
    const before = s.rows();
    if ((await syncAndCheck(s, wrong)) === "ok") covered = before;
    s.clock.t += i === 1 || i === 4 ? 301_000 : 1_000;
  }
  if (s.ended()) {
    const found = await s.restored();
    if (covered > 0 && found.some((answer) => !(Number(answer) >= covered)))
      wrong.push(`synced ${covered} rows before the end, a start restores ${found.join(" or ")}`);
    s.startAgain();
    s.clock.t -= 60 * MINUTE;
    s.insert();
  }
  s.clock.t += MINUTE;
  const before = s.rows();
  if ((await syncAndCheck(s, wrong)) === "ok") covered = before;
  s.insert();
  const sealed = await settled(s, s.seal());
  if (sealed === "ended") {
    const found = await s.restored();
    if (covered > 0 && found.some((answer) => !(Number(answer) >= covered)))
      wrong.push(`synced ${covered} rows before the end, a start restores ${found.join(" or ")}`);
  } else if (!isErr(sealed)) {
    const found = await s.restored();
    if (not(found, s.rows())) wrong.push(`sealed with ${s.rows()} rows, a start restores ${found.join(" or ")}`);
  }
  return wrong;
}

describe("replication/sqlite with a store that fails one call of a run", () => {
  it.each(["refused", "kept", "late", "behind", "ended", "ended late"] as const)(
    "leaves a replica a start restores in full, whichever call is %s",
    async (fault) => {
      const whole = site();
      expect(await problemsOfRun(whole)).toEqual([]);
      expect(whole.calls.length).toBeGreaterThan(20);
      const found: string[] = [];
      for (let call = 1; call <= whole.calls.length; call++) {
        const s = site(new Map([[call, fault]]));
        found.push(...(await problemsOfRun(s)).map((problem) => `${s.calls[call - 1] ?? ""}: ${problem}`));
      }
      expect(found).toEqual([]);
    },
    120_000,
  );
});
