import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const IMPL = fileURLToPath(new URL("./impl.ts", import.meta.url));

const SCRIPT = `
const { DatabaseSync } = await import("node:sqlite");
const { pathToFileURL } = await import("node:url");
const [impl, file, mode] = process.argv.slice(1);
const { createReplicationSqlite } = await import(pathToFileURL(impl).href);
const stored = new Map();
const blobs = {
  put: async (key, data) => (stored.set(key, new Uint8Array(data)), { ok: true, value: undefined }),
  get: async (key) => ({ ok: true, value: stored.get(key) ?? null }),
  remove: async (key) => (stored.delete(key), { ok: true, value: undefined }),
  move: async (from, to) => (stored.set(to, stored.get(from)), stored.delete(from), { ok: true, value: undefined }),
  list: async (prefix) => ({ ok: true, value: [...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })) }),
};
const app = new DatabaseSync(file);
app.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
const insert = (rows) => {
  app.exec("BEGIN");
  for (let i = 0; i < rows; i++) app.prepare("INSERT INTO t (v) VALUES (?)").run("x".repeat(2000));
  app.exec("COMMIT");
};
insert(200);
const config = { file, prefix: "replica/", checkpointBytes: mode === "open" ? 1 : 1024 * 1024 * 1024, checkpointSeconds: mode === "checkpoint" ? 0 : 300, snapshotSeconds: 86400, retentionSeconds: 172800, restoreOnStart: false };
const repl = createReplicationSqlite(config, blobs, Date.now, { copyBackBytes: 0 });
const outcomes = [];
for (let round = 0; round < 3; round++) {
  const synced = await repl.sync();
  outcomes.push(synced.ok ? "ok" : synced.error.message);
  insert(50);
}
repl.close();
app.close();
console.log(JSON.stringify(outcomes));
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function syncAlone(mode: "open" | "checkpoint"): { status: number | null; stdout: string; stderr: string } {
  const dir = tempDir("kestrel-repl-alone-");
  dirs.push(dir);
  const run = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", SCRIPT, IMPL, join(dir, "live.db"), mode],
    { encoding: "utf8", timeout: 60_000 },
  );
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("replication/sqlite in a process that has nothing else to wait for", () => {
  it("settles every awaited sync while the WAL found at open is copied back on a worker thread", () => {
    const run = syncAlone("open");
    expect(run.stderr).not.toContain("unsettled top-level await");
    expect({ status: run.status, stdout: run.stdout.trim() }).toEqual({
      status: 0,
      stdout: JSON.stringify(["ok", "ok", "ok"]),
    });
  });

  it("settles every awaited sync whose checkpoint copies frames back on a worker thread", () => {
    const run = syncAlone("checkpoint");
    expect(run.stderr).not.toContain("unsettled top-level await");
    expect({ status: run.status, stdout: run.stdout.trim() }).toEqual({
      status: 0,
      stdout: JSON.stringify(["ok", "ok", "ok"]),
    });
  });
});
