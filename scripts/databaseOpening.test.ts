import { once } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeBlobstore } from "../packages/contracts/src/testing/fakeBlobstore.ts";
import { expectOk } from "../packages/contracts/src/testing/result.ts";
import { isKestrelBootError } from "../packages/core/src/errors.ts";
import { createPersistenceSqlite } from "../packages/persistence-sqlite/impl.ts";
import { createReplicationSqlite } from "../packages/replication-sqlite/impl.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const HOLDER = `
const { DatabaseSync } = require("node:sqlite");
const { parentPort, workerData } = require("node:worker_threads");
const db = new DatabaseSync(workerData.file);
db.exec(workerData.begin);
db.prepare("SELECT count(*) FROM sqlite_master").get();
parentPort.postMessage("held");
setTimeout(() => {
  db.exec("COMMIT");
  db.close();
}, workerData.ms);
`;

const LOCKS = [
  ["reads", "BEGIN"],
  ["writes", "BEGIN IMMEDIATE"],
  ["has locked it for itself", "BEGIN EXCLUSIVE"],
] as const;

const ended: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const end of ended.splice(0).reverse()) await end();
});

function newFile(): string {
  const dir = tempDir("kestrel-opening-");
  ended.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "kestrel.db");
}

async function heldFile(begin: string, ms: number): Promise<string> {
  const file = newFile();
  const first = new DatabaseSync(file);
  first.exec("CREATE TABLE t (a)");
  first.close();
  const worker = new Worker(HOLDER, { eval: true, workerData: { file, begin, ms } });
  const exit = once(worker, "exit");
  ended.push(() => exit);
  await once(worker, "message");
  return file;
}

function thrownBy(open: () => { close: () => unknown }): unknown {
  try {
    open().close();
    return null;
  } catch (thrown) {
    return thrown;
  }
}

const replicationOf = (file: string) =>
  createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 86_400,
      retentionSeconds: 604_800,
      restoreOnStart: false,
    },
    createFakeBlobstore(),
  );

describe("opening a database that is not in WAL mode yet while another connection works on it", () => {
  it.each(LOCKS)("lets persistence/sqlite wait while that one %s", async (_what, begin) => {
    const db = createPersistenceSqlite({ file: await heldFile(begin, 300) });
    ended.push(() => db.close());
    expectOk(await db.ensureCollection("things", { name: "string" }));
  });

  it.each(LOCKS)("lets replication/sqlite wait while that one %s", async (_what, begin) => {
    const replication = replicationOf(await heldFile(begin, 300));
    ended.push(() => replication.close());
    expectOk(await replication.sync());
  });

  it.each(LOCKS)("names the cause and the fix when that one %s for longer than busyTimeoutMs", async (_what, begin) => {
    const file = await heldFile(begin, 1500);
    const thrown = thrownBy(() => createPersistenceSqlite({ file, busyTimeoutMs: 100 }));
    expect(isKestrelBootError(thrown)).toBe(true);
    expect(thrown).toMatchObject({
      module: "persistence/sqlite",
      code: "database-locked",
      reason: `${file} could not be opened, because another process kept it locked for 100 ms; start again once that process has finished its start, its restore or its backup, or raise busyTimeoutMs`,
      cause: { errcode: 5 },
    });
  });

  it("passes on what SQLite says of a file that is no database", () => {
    const file = newFile();
    writeFileSync(file, "a text that is long enough to be read as the header of a database ".repeat(3));
    expect(thrownBy(() => createPersistenceSqlite({ file }))).toMatchObject({ message: "file is not a database" });
  });
});
