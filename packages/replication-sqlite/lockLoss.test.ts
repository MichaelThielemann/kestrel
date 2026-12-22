import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

const DROPS_ITS_LOCKS = `
const { closeSync, openSync } = await import("node:fs");
const { DatabaseSync } = await import("node:sqlite");
const [file] = process.argv.slice(1);
const db = new DatabaseSync(file);
db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x TEXT)");
const insert = db.prepare("INSERT INTO t VALUES (?)");
const write = (n) => { for (let i = 0; i < n; i++) insert.run("x".repeat(500)); };
write(20);
db.prepare("SELECT count(*) FROM t").get();
for (const path of [file, file + "-shm"]) closeSync(openSync(path, "r"));
process.stdin.on("data", (data) => {
  if (String(data).trim() === "keep-writing") {
    process.stdout.write("writing\\n");
    for (;;) write(100);
  }
  write(Number(String(data).trim()));
  process.stdout.write("written\\n");
});
process.stdout.write("ready\\n");
`;

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function lockless() {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kestrel-lock-loss-"));
  dirs.push(dir);
  const file = join(dir, "live.db");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", DROPS_ITS_LOCKS, file], { stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
  const answered = () => new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
  await answered();
  return {
    file,
    pid: child.pid ?? 0,
    exited: () => new Promise<NodeJS.Signals | null>((resolve) => child.once("exit", (_code, signal) => resolve(signal))),
    gone: () => child.exitCode !== null || child.signalCode !== null,
    async keepWriting() {
      const writing = answered();
      child.stdin.write("keep-writing\n");
      await writing;
    },
    async write(rows: number) {
      const done = answered();
      child.stdin.write(`${rows}\n`);
      await done;
    },
    kill: () =>
      new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.kill("SIGKILL");
      }),
  };
}

function rows(file: string, readOnly: boolean): unknown {
  const db = new DatabaseSync(file, { readOnly });
  try {
    return db.prepare("SELECT count(*) AS n FROM t").get()?.["n"];
  } finally {
    db.close();
  }
}

const openElsewhere = (file: string, readOnly: boolean): void => {
  execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", `const d = new (require("node:sqlite").DatabaseSync)(process.argv[1], { readOnly: ${readOnly} }); d.prepare("SELECT count(*) FROM t").get(); d.close();`, file]);
};

const holds = (pid: number, target: string): string | undefined =>
  readdirSync(`/proc/${pid}/fd`)
    .map((fd) => `/proc/${pid}/fd/${fd}`)
    .find((link) => {
      try {
        return readlinkSync(link) === target;
      } catch {
        return false;
      }
    });

function rescueScript(): string {
  const guide = readFileSync(new URL("../../docs/operations.md", import.meta.url), "utf8");
  const block = /```sh\n( {3}#!\/bin\/sh\n[\s\S]*?) {3}```/.exec(guide)?.[1];
  if (block === undefined) throw new Error("docs/operations.md holds no rescue script");
  return block.replace(/^ {3}/gm, "");
}

describe.skipIf(process.platform !== "linux")("a process that dropped its own locks on the database", () => {
  it("keeps its log when another process opens the database read-only while nothing is written", async () => {
    const server = await lockless();
    openElsewhere(server.file, true);
    expect(holds(server.pid, `${server.file}-wal`)).toBeDefined();
    await server.write(5);
    await server.kill();
    expect(rows(server.file, false)).toBe(25);
  });

  it("dies of SIGBUS when another process opens the database read-only while it writes", async () => {
    const server = await lockless();
    const exit = server.exited();
    await server.keepWriting();
    for (let i = 0; i < 20 && !server.gone(); i++) {
      openElsewhere(server.file, true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(await exit).toBe("SIGBUS");
  });

  it("loses its log to a writing connection, and the documented script copies out what it wrote since", async () => {
    const server = await lockless();
    openElsewhere(server.file, false);
    await server.write(30);
    expect(holds(server.pid, `${server.file}-wal (deleted)`)).toBeDefined();
    const script = `${server.file}.rescue.sh`;
    writeFileSync(script, rescueScript());
    const out = `${server.file}.rescued`;
    execFileSync("sh", [script, String(server.pid), server.file, out]);
    await server.kill();
    expect(rows(server.file, false)).toBe(20);
    expect(rows(join(out, "rescue.db"), false)).toBe(50);
  });
});
