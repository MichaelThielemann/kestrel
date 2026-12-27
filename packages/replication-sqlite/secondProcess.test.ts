import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const IMPL = fileURLToPath(new URL("./impl.ts", import.meta.url));
const PERSISTENCE = fileURLToPath(new URL("../persistence-sqlite/impl.ts", import.meta.url));

const SERVER = `
const { execFileSync } = await import("node:child_process");
const { rmSync } = await import("node:fs");
const { pathToFileURL } = await import("node:url");
const [impl, persistence, file, scenario] = process.argv.slice(1);
const { createReplicationSqlite } = await import(pathToFileURL(impl).href);
const { createPersistenceSqlite } = await import(pathToFileURL(persistence).href);
const stored = new Map();
const blobs = {
  put: async (key, data) => (stored.set(key, new Uint8Array(data)), { ok: true, value: undefined }),
  get: async (key) => ({ ok: true, value: stored.get(key) ?? null }),
  remove: async (key) => (stored.delete(key), { ok: true, value: undefined }),
  list: async (prefix) => ({ ok: true, value: [...stored].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })) }),
};
const errors = [];
const logger = { debug() {}, info() {}, warn() {}, error: (message) => errors.push(message) };
const config = { file, prefix: "replica/", checkpointBytes: 1, checkpointSeconds: 300, snapshotSeconds: 86400, retentionSeconds: 172800, restoreOnStart: false };
const repl = createReplicationSqlite(config, blobs, Date.now, { copyBackBytes: 0, checkIntervalMs: 20, logger });
const db = createPersistenceSqlite({ file });
await db.ensureCollection("notes", { text: "string" });
let rows = 0;
const add = async () => {
  const added = await db.createOne("notes", { id: "n" + rows, text: "x".repeat(4000) }).catch((cause) => ({ ok: false, error: cause }));
  if (added.ok) rows++;
  return added.ok;
};
const elsewhere = (sql) => execFileSync(process.execPath, ["--no-warnings", "-e", "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);process.stdout.write(JSON.stringify(d.prepare(process.argv[2]).all()));d.close();", file, sql], { encoding: "utf8" });
const count = () => JSON.parse(elsewhere("SELECT count(*) AS n FROM notes"))[0].n;

await add();
await repl.sync();
for (let i = 0; i < 5; i++) await add();
await repl.sync();
const report = {};
if (scenario === "opened-elsewhere") {
  count();
  for (let i = 0; i < 3; i++) await add();
  report.written = rows;
  report.seenElsewhere = count();
  const synced = await repl.sync();
  report.shippedFrames = synced.ok ? synced.value.frames > 0 : synced.error.message;
  report.health = repl.health().ok;
} else if (scenario === "opened-while-writing") {
  const { spawn } = await import("node:child_process");
  let done = false;
  const reader = spawn(process.execPath, ["--no-warnings", "-e", "const {DatabaseSync,backup}=require('node:sqlite');(async()=>{for(let i=0;i<8;i++){const d=new DatabaseSync(process.argv[1],{readOnly:i%2===0});await backup(d,process.argv[1]+'.copy',{rate:1e6});d.close();}})()", file], { stdio: "inherit" });
  reader.on("exit", (code) => {
    done = code;
  });
  while (done === false) {
    await add();
    await new Promise((resolve) => setImmediate(resolve));
  }
  report.opener = done;
  report.seenElsewhere = count() === rows;
  report.written = rows > 6;
  report.health = repl.health().ok;
  report.shipped = (await repl.sync()).ok;
  report.total = rows;
} else {
  rmSync(file + "-wal");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const health = repl.health();
  report.health = { ok: health.ok, restartRequired: health.restartRequired === true, namesWal: String(health.reason).includes("-wal") };
  const before = performance.now();
  report.writeAccepted = await add();
  report.answeredAtOnce = performance.now() - before < 1000;
  report.syncOk = (await repl.sync()).ok;
  report.sealOk = (await repl.seal()).ok;
  report.notes = repl.notes().map((note) => note.code);
  report.logged = errors.length;
}
console.log(JSON.stringify(report));
process.kill(process.pid, "SIGKILL");
`;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rowsIn(file: string): unknown {
  const db = new DatabaseSync(file);
  try {
    return db.prepare("SELECT count(*) AS n FROM notes").get()?.["n"];
  } finally {
    db.close();
  }
}

function serve(scenario: "opened-elsewhere" | "opened-while-writing" | "wal-removed"): {
  report: unknown;
  file: string;
} {
  const dir = tempDir("kestrel-repl-second-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const run = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", SERVER, IMPL, PERSISTENCE, file, scenario],
    { encoding: "utf8", timeout: 60_000 },
  );
  expect({ signal: run.signal, stderr: run.stderr }).toEqual({ signal: "SIGKILL", stderr: "" });
  return { report: JSON.parse(run.stdout), file };
}

describe.skipIf(process.platform === "win32")("replication/sqlite beside another process", () => {
  it("keeps the WAL when another process opens and closes the database, so later rows are seen there and survive a hard stop", () => {
    const { report, file } = serve("opened-elsewhere");
    expect(report).toEqual({ written: 9, seenElsewhere: 9, shippedFrames: true, health: true });
    expect(rowsIn(file)).toBe(9);
  });

  it("goes on writing and loses nothing while another process opens the database read-only and read-write", () => {
    const { report, file } = serve("opened-while-writing");
    expect(report).toMatchObject({ opener: 0, seenElsewhere: true, written: true, health: true, shipped: true });
    expect(report).toHaveProperty("total", rowsIn(file));
  });

  it("asks for a restart, logs and refuses writes once the WAL was removed under it", () => {
    expect(serve("wal-removed").report).toEqual({
      health: { ok: false, restartRequired: true, namesWal: true },
      writeAccepted: false,
      answeredAtOnce: true,
      syncOk: false,
      sealOk: true,
      notes: ["wal-lost"],
      logged: 1,
    });
  });
});
