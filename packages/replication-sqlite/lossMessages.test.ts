import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { checksumDocument, createReplicationSqlite, type Replication } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { checkSkippedRestore } from "./restoreFreshness.ts";
import { applySegment } from "./wal.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const RAW = "EDQUOT: disk quota exceeded, write '/srv/objects/replica'";
const quota = () => Object.assign(new Error(RAW), { code: "EDQUOT" });
const denied = (): BlobstoreError =>
  storageFailure(
    "blobstore/s3: could not list the files",
    Object.assign(new Error("not allowed"), { name: "AccessDenied" }),
  );
const DENIED_FIX = "give the server's account or access key the right to read, write, list and delete there";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function folder(): string {
  const dir = tempDir("kestrel-repl-say-");
  cleanups.push(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function memory() {
  const stored = new Map<string, Uint8Array>();
  const state: { put: () => BlobstoreError | null; list: () => BlobstoreError | null } = {
    put: () => null,
    list: () => null,
  };
  const blobs: Blobstore = {
    async put(key, data) {
      const refusal = state.put();
      if (refusal !== null) return err(refusal);
      stored.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => ok(stored.get(key) ?? null),
    remove: async (key) => {
      stored.delete(key);
      return ok();
    },
    move: async () => ok(),
    async list(prefix) {
      const refusal = state.list();
      return refusal === null
        ? ok(
            [...stored]
              .filter(([key]) => key.startsWith(prefix))
              .map(([key, data]) => ({ key, size: data.byteLength })),
          )
        : err(refusal);
    },
  };
  return { blobs, stored, state };
}

function running() {
  const dir = folder();
  const file = join(dir, "live.db");
  const store = memory();
  const lines: Array<{ level: "warn" | "error"; message: string; data: Record<string, unknown> | undefined }> = [];
  const logger = {
    ...silentLogger,
    warn: (message: string, data?: Record<string, unknown>) => void lines.push({ level: "warn", message, data }),
    error: (message: string, data?: Record<string, unknown>) => void lines.push({ level: "error", message, data }),
  };
  const app = new DatabaseSync(file);
  app.exec(
    "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)",
  );
  const config = {
    file,
    prefix: "replica/",
    checkpointBytes: 4 * 1024 * 1024,
    checkpointSeconds: 300,
    snapshotSeconds: 86_400,
    retentionSeconds: 172_800,
    restoreOnStart: false,
  };
  const repl: Replication = createReplicationSqlite(config, store.blobs, Date.now, { logger, checkIntervalMs: 5 });
  cleanups.push(() => app.close());
  cleanups.push(() => repl.close());
  const add = () => void app.prepare("INSERT INTO notes (text) VALUES ('a')").run();
  const about = (part: string) => lines.filter((line) => line.message.includes(part));
  return { dir, file, repl, add, about, ...store };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const codes = (repl: Replication): string[] => repl.notes().map((note) => note.code);
const LOST = "replication/sqlite: files of the database were removed or replaced under this process";
const COULD_NOT_SHIP = "could not ship the writes the replica lacks";

describe.skipIf(process.platform === "win32")("replication/sqlite: what it says after its files were lost", () => {
  async function lostWhile(put: () => BlobstoreError | null) {
    const run = running();
    run.add();
    expectOk(await run.repl.sync());
    run.add();
    run.state.put = put;
    rmSync(`${run.file}-wal`);
    return run;
  }

  it("answers the reason the shipping fails for and what a restart loses, without a path or the text of the exception", async () => {
    const run = await lostWhile(() => {
      throw quota();
    });
    for (const failed of [
      expectErr(await run.repl.sync(), "TRANSIENT"),
      expectErr(await run.repl.snapshot(), "TRANSIENT"),
    ]) {
      expect(failed.message).toBe(
        `${LOST}; the replica lacks writes of this process, and a restart before they are shipped can lose them. The last attempt failed: replication/sqlite: shipping ended early: no space left`,
      );
      expect(failed).toMatchObject({
        retryable: false,
        details: { reason: "storage-full" },
        hint: "free space or raise the quota",
      });
    }
    const health = run.repl.health();
    const told = [health.ok ? "" : health.reason, ...run.repl.notes().map((note) => note.text)].join("\n");
    expect(told).toContain("a restart before they are shipped can lose them");
    expect(told).toContain("shipping ended early: no space left");
    expect(told).not.toContain("/srv/objects");
  });

  it("logs the text of the exception once per cause, however often it tries", async () => {
    let failures = 0;
    let cause = quota;
    const run = await lostWhile(() => {
      failures++;
      throw cause();
    });
    await until(() => failures > 3);
    expect(run.about(COULD_NOT_SHIP)).toHaveLength(1);
    expect(run.about(COULD_NOT_SHIP)[0]).toMatchObject({
      level: "error",
      data: {
        reason: "storage-full",
        cause: expect.stringContaining(RAW) as unknown,
        hint: "free space or raise the quota",
      },
    });
    cause = () => Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" });
    await until(() => run.about(COULD_NOT_SHIP).length > 1);
    cause = quota;
    const before = failures;
    await until(() => failures > before);
    expect(run.about(COULD_NOT_SHIP).map((line) => line.data?.["reason"])).toEqual([
      "storage-full",
      "storage-unreachable",
    ]);
  });

  it("takes the reason of the store and says when a repeat can succeed", async () => {
    const run = await lostWhile(() =>
      storageFailure(
        "blobstore/s3: could not write the file",
        Object.assign(new Error("slow down"), { name: "SlowDown" }),
      ),
    );
    expect(expectErr(await run.repl.sync(), "TRANSIENT")).toMatchObject({
      retryable: true,
      details: { reason: "storage-busy" },
      message: expect.stringContaining("blobstore/s3: could not write the file: storage busy") as unknown,
    });
  });

  it("answers that everything is shipped once it is", async () => {
    const run = await lostWhile(() => null);
    await until(() => !run.repl.health().ok);
    const failed = expectErr(await run.repl.sync(), "TRANSIENT");
    expect(failed).toMatchObject({
      message: `${LOST}; every write of this process is in the replica, and the call works again after a restart`,
      details: { reason: "database-lost" },
      hint: "restart the process",
      retryable: true,
    });
  });

  it("answers that nothing can be shipped without a snapshot in the replica", async () => {
    const run = running();
    run.add();
    rmSync(`${run.file}-wal`);
    const failed = expectErr(await run.repl.sync(), "TRANSIENT");
    expect(failed).toMatchObject({
      message: `${LOST}; the replica holds no snapshot of this process, so its writes cannot be shipped, and a restart can lose those the database file lacks`,
      details: { reason: "database-lost" },
      hint: "copy the data out, then stop the server",
      retryable: false,
    });
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "replication/sqlite: files it cannot look at",
  () => {
    it("notes the reason and what goes unnoticed, and logs the text of the system once", async () => {
      const run = running();
      run.add();
      chmodSync(run.dir, 0o000);
      await until(() => codes(run.repl).includes("files-check-failed"));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(run.repl.notes()).toEqual([
        {
          code: "files-check-failed",
          text: "replication/sqlite: the database files could not be checked: access denied; a file that is removed or replaced meanwhile goes unnoticed",
        },
      ]);
      expect(run.about("the database files could not be checked")).toEqual([
        {
          level: "warn",
          message:
            "replication/sqlite: the database files could not be checked; a file that is removed or replaced meanwhile goes unnoticed",
          data: expect.objectContaining({
            file: run.file,
            reason: "storage-access-denied",
            cause: expect.stringContaining("EACCES") as unknown,
            hint: DENIED_FIX,
          }) as unknown,
        },
      ]);
    });
  },
);

describe("replication/sqlite: a sync that throws", () => {
  it("leaves the text of the exception out of the note and keeps it in the log", async () => {
    const dir = folder();
    const file = join(dir, "live.db");
    new DatabaseSync(file).close();
    const { blobs, state } = memory();
    const logged: Array<Record<string, unknown> | undefined> = [];
    let t = Date.UTC(2026, 0, 1);
    const config = {
      file,
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 86_400,
      retentionSeconds: 172_800,
      restoreOnStart: false,
    };
    const repl = createReplicationSqlite(config, blobs, () => t, {
      logger: { ...silentLogger, warn: (_message, data) => void logged.push(data) },
      checkIntervalMs: 60_000,
    });
    cleanups.push(() => repl.close());
    state.put = () => {
      throw new Error("signature of /srv/keys/replica.pem is broken");
    };
    for (let i = 0; i < 5; i++) {
      await repl.sync().catch(() => undefined);
      t += 60_000;
    }
    await repl.sync().catch(() => undefined);
    const [behind] = repl.notes();
    expect(behind?.code).toBe("sync-behind");
    expect(behind?.text).toContain("the last one failed: replication/sqlite: the sync ended early: cause unknown");
    expect(behind?.text).toContain("loses every change after it");
    expect(behind?.text).not.toContain("/srv/keys");
    expect(logged[0]).toMatchObject({ cause: expect.stringContaining("/srv/keys/replica.pem") as unknown });
  });
});

describe("replication/sqlite: what a start, a stop and a restore say", () => {
  function deps(blobs: Blobstore, dir: string, lines: Array<Record<string, unknown> | undefined> = []): Deps {
    return {
      get: <T>(): T => boundaryCast<T>(blobs, "host"),
      find: <T>(): T | undefined => undefined,
      logger: { ...silentLogger, error: (_message, data) => void lines.push(data) },
      root: dir,
      bootStartedAt: Date.now() + 60_000,
      eventTriggers: [],
    };
  }

  it("names the fix in the boot error, which shows no cause", async () => {
    const dir = folder();
    const { blobs, state } = memory();
    state.list = denied;
    const config = configSchema.parse({ file: join(dir, "live.db"), prefix: "replica/", siteId: "test-site" });
    await expect(module.setup(config, deps(blobs, dir))).rejects.toThrow(
      `blobstore/s3: could not list the files: access denied; ${DENIED_FIX}`,
    );
    writeFileSync(config.file, "x");
    await expect(checkSkippedRestore(config, blobs, silentLogger, Date.now() - 1000, () => Date.now())).rejects.toThrow(
      `access denied; ${DENIED_FIX}`,
    );
  });

  it("names the way back in the boot error of a replica whose newest state is damaged", async () => {
    const dir = folder();
    const { blobs, stored } = memory();
    const generation = "20260101T000000Z";
    const snapshot = new Uint8Array(8192).fill(0xff);
    stored.set(`replica/gen/${generation}/snapshot.db`, snapshot);
    stored.set(`replica/gen/${generation}/snapshot.db.sha256`, checksumDocument(snapshot));
    const config = configSchema.parse({ file: join(dir, "live.db"), prefix: "replica/", siteId: "test-site" });
    await expect(module.setup(config, deps(blobs, dir))).rejects.toThrow(
      /^replication\/sqlite: the database rebuilt from generation 20260101T000000Z up to 20260101T000000Z fails SQLite's quick_check, so nothing was restored: .*; go back to a time before the damage, which loses what was saved after it: kestrel restore --at <time>, restoreFromBlobs with at, or a backup$/,
    );
  });

  it("logs the causes of a stop that threw", async () => {
    const dir = folder();
    const { blobs, state } = memory();
    const lines: Array<Record<string, unknown> | undefined> = [];
    const file = join(dir, "live.db");
    const app = new DatabaseSync(file);
    app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (x)");
    cleanups.push(() => app.close());
    const instance = await module.setup(
      configSchema.parse({ file, prefix: "replica/", siteId: "test-site", restoreOnStart: false }),
      deps(blobs, dir, lines),
    );
    app.exec("INSERT INTO t VALUES (1)");
    state.put = () => {
      throw new Error("the upload ended", { cause: new Error("socket hang up") });
    };
    await module.teardown?.(instance);
    expect(lines).toEqual([expect.objectContaining({ error: "the upload ended", cause: "socket hang up" })]);
  });

  it("says which forms of a time prepareRestore takes", async () => {
    const dir = folder();
    mkdirSync(join(dir, "data"));
    const instance = await module.setup(
      configSchema.parse({
        file: join(dir, "data", "live.db"),
        prefix: "replica/",
        siteId: "test-site",
        restoreOnStart: false,
      }),
      deps(memory().blobs, dir),
    );
    const answer = await module.steps!(instance).prepareRestore(
      createContext({ trigger: { kind: "http", name: "t" }, payload: { at: "yesterday" } }),
    );
    expect(expectErr(answer, "VALIDATION").message).toBe(
      'invalid "at" value "yesterday": neither a number of epoch milliseconds nor an ISO 8601 date and time such as 2026-01-31T12:00:00Z',
    );
    await module.teardown?.(instance);
  });

  it("names the segment that has no header", () => {
    expect(() => applySegment(new Uint8Array(4096), new Uint8Array(64), "replica/gen/a/wal/1.wal")).toThrow(
      "replication/sqlite: replica/gen/a/wal/1.wal does not start with a write-ahead log header",
    );
  });
});
