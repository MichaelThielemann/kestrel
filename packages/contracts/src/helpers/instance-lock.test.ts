import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { instanceLockFile, type InstanceLock } from "@michaelthielemann/kestrel/instanceLock";
import { acquireInstanceLock } from "./instance-lock.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const LOCK_MODULE = new URL("./instance-lock.ts", import.meta.url).href;

let dir: string;
let file: string;
const held: InstanceLock[] = [];
const children: ChildProcess[] = [];

function take(path = file, opts: { optOut?: string } = {}): InstanceLock {
  const lock = acquireInstanceLock(path, { module: "store/sqlite", ...opts });
  held.push(lock);
  return lock;
}

function lockFile(path = file): string {
  const lockPath = instanceLockFile(path);
  if (lockPath === undefined) throw new Error(`${path} names no lock file`);
  return lockPath;
}

function infoFile(): string {
  return `${lockFile()}.info`;
}

function entries(): string[] {
  return readdirSync(dir)
    .filter((name) => !name.endsWith(".mjs"))
    .sort();
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected a throw");
}

function reasonOf(err: unknown): string {
  expect(err).toBeInstanceOf(KestrelBootError);
  return err instanceof KestrelBootError ? err.reason : "";
}

beforeEach(() => {
  dir = realpathSync(tempDir("kestrel-instance-lock-"));
  file = join(dir, "app.db");
});

afterEach(() => {
  for (const lock of held.splice(0)) lock.release();
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

function holderScript(): string {
  const script = join(dir, `holder-${randomUUID()}.mjs`);
  writeFileSync(
    script,
    [
      `import { acquireInstanceLock } from ${JSON.stringify(LOCK_MODULE)};`,
      'const [file, startAt, ending = "wait"] = process.argv.slice(2);',
      "const idle = Number(startAt) - Date.now() - 30;",
      "if (idle > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, idle);",
      "while (Date.now() < Number(startAt)) {}",
      "let line;",
      "try {",
      '  acquireInstanceLock(file, { module: "store/sqlite" });',
      '  line = "won";',
      "} catch (err) {",
      "  line = `lost:${err.code}`;",
      "}",
      'process.stdout.write(line + "\\n");',
      'if (ending === "exit") process.exit(3);',
      'if (ending === "throw") setTimeout(() => { throw new Error("boom"); }, 10);',
      "else {",
      "  process.stdin.resume();",
      '  process.stdin.on("end", () => process.exit(0));',
      "}",
    ].join("\n"),
  );
  return script;
}

function plainLockScript(): string {
  const script = join(dir, `plain-${randomUUID()}.mjs`);
  writeFileSync(
    script,
    [
      'import { DatabaseSync } from "node:sqlite";',
      "let line;",
      "try {",
      "  const connection = new DatabaseSync(`${process.argv[2]}.instance-lock`, { timeout: 0 });",
      '  connection.exec("PRAGMA journal_mode = MEMORY");',
      '  connection.exec("BEGIN EXCLUSIVE");',
      "  globalThis.held = connection;",
      '  line = "won";',
      "} catch (err) {",
      "  line = `lost:${err.code}`;",
      "}",
      'process.stdout.write(line + "\\n");',
      "process.stdin.resume();",
      'process.stdin.on("end", () => process.exit(0));',
    ].join("\n"),
  );
  return script;
}

interface Racer {
  child: ChildProcess;
  line: Promise<string>;
}

function start(script: string, startAt = 0, ending = "wait"): Racer {
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", script, file, String(startAt), ending],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  children.push(child);
  let out = "";
  const line = new Promise<string>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const found = /^(won|lost:.*)$/m.exec(out);
      if (found !== null) resolve(found[1] ?? "");
    });
    child.on("exit", (code, signal) =>
      reject(new Error(`child exited with ${String(code ?? signal)} before reporting`)),
    );
  });
  line.catch(() => undefined);
  return { child, line };
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once("exit", () => resolve());
  });
}

describe("acquireInstanceLock", () => {
  it("holds the lock in a lock file next to the database and records host, pid and start time beside it, and leaves nothing else", () => {
    take();
    expect(entries()).toEqual(["app.db.instance-lock", "app.db.instance-lock.info"]);
    expect(lockFile()).toBe(`${file}.instance-lock`);
    const record: unknown = JSON.parse(readFileSync(infoFile(), "utf8"));
    expect(record).toMatchObject({ pid: process.pid, host: hostname() });
    expect(
      Number.isNaN(
        Date.parse(
          record !== null && typeof record === "object" && "startedAt" in record ? String(record.startedAt) : "",
        ),
      ),
    ).toBe(false);
  });

  it("creates the database's directory when it does not exist yet", () => {
    take(join(dir, "nested", "deeper", "app.db"));
    expect(existsSync(join(dir, "nested", "deeper", "app.db.instance-lock"))).toBe(true);
  });

  it("takes no lock and creates no file for an in-memory or temporary database", () => {
    for (const name of [
      ":memory:",
      "",
      "file::memory:?cache=shared",
      "file:app.db?mode=memory",
      "file:app.db?vfs=memdb",
    ]) {
      const lock = take(name);
      expect(lock.health()).toEqual({ ok: true });
      lock.release();
    }
    expect(entries()).toEqual([]);
  });

  it("locks the database file a file: URI names", () => {
    take(`file:${file}?mode=rwc`);
    expect(existsSync(lockFile())).toBe(true);
    expect(take(file).health()).toEqual({ ok: true });
  });

  it("is shared by several holders in one process, and the files disappear only with the last release", () => {
    const first = take();
    const second = take();
    first.release();
    first.release();
    expect(existsSync(lockFile())).toBe(true);
    expect(second.health()).toEqual({ ok: true });
    second.release();
    expect(entries()).toEqual([]);
  });

  it("can be taken again after the last release", () => {
    take().release();
    take();
    expect(existsSync(lockFile())).toBe(true);
  });

  it("names one lock for every spelling of the same file", () => {
    const link = join(dir, "link");
    symlinkSync(dir, link);
    const lock = take(join(link, "app.db"));
    expect(existsSync(lockFile())).toBe(true);
    expect(take(file).health()).toEqual({ ok: true });
    lock.release();
  });

  it("is shared by two copies of the module loaded into one process", async () => {
    const copy = boundaryCast<{ acquireInstanceLock: typeof acquireInstanceLock }>(
      await import(`${LOCK_MODULE}?second-copy`),
      "host",
    );
    const first = take();
    const second = copy.acquireInstanceLock(file, { module: "store/sqlite" });
    first.release();
    expect(existsSync(lockFile())).toBe(true);
    second.release();
    expect(existsSync(lockFile())).toBe(false);
  });

  it("refuses a lock that another process holds, naming its host, pid and start time and the opt-out, and leaves its files alone", async () => {
    const holder = start(holderScript());
    expect(await holder.line).toBe("won");
    const before = [readFileSync(infoFile(), "utf8"), entries()];

    const err = thrownBy(() => take());

    expect(err).toMatchObject({ code: "instance-locked", module: "store/sqlite" });
    const reason = reasonOf(err);
    expect(reason).toContain(`host "${hostname()}", pid ${holder.child.pid}`);
    expect(reason).toContain("started ");
    expect(reason).toContain("allowConcurrentProcesses: true");
    expect([readFileSync(infoFile(), "utf8"), entries()]).toEqual(before);
    expect(reasonOf(thrownBy(() => take(file, { optOut: "shared: true" })))).toContain("set shared: true");
  });

  it("takes the lock at once after the holder was killed with SIGKILL, with its files left behind", async () => {
    const holder = start(holderScript());
    expect(await holder.line).toBe("won");
    expect(reasonOf(thrownBy(() => take()))).toContain(String(holder.child.pid));

    holder.child.kill("SIGKILL");
    await exited(holder.child);
    expect(existsSync(lockFile())).toBe(true);

    const startedAt = Date.now();
    const lock = take();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(lock.health()).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(infoFile(), "utf8"))).toMatchObject({ pid: process.pid });
  }, 20_000);

  it("keeps the other process off again once it holds the lock, and lets it in after the release", async () => {
    const lock = take();
    const script = holderScript();
    const refused = start(script);
    expect(await refused.line).toBe("lost:instance-locked");
    lock.release();
    const winner = start(script);
    expect(await winner.line).toBe("won");
  }, 20_000);

  it("lets exactly one of two or four processes win the race for a free lock", async () => {
    for (const count of [2, 4, 2, 4]) {
      const script = holderScript();
      const startAt = Date.now() + 800;
      const racers = Array.from({ length: count }, () => start(script, startAt));
      const lines = (await Promise.all(racers.map((racer) => racer.line))).sort();
      expect(lines).toEqual([...Array<string>(count - 1).fill("lost:instance-locked"), "won"]);
      for (const racer of racers) racer.child.stdin?.end();
      await Promise.all(racers.map((racer) => exited(racer.child)));
      expect(entries()).toEqual([]);
    }
  }, 60_000);

  it("removes its files when the process ends through process.exit() or an uncaught exception without releasing", async () => {
    for (const ending of ["exit", "throw"]) {
      const run = start(holderScript(), 0, ending);
      expect(await run.line).toBe("won");
      await exited(run.child);
      expect(entries()).toEqual([]);
    }
  }, 20_000);

  it("refuses a lock that a worker thread of this process holds, naming this process", async () => {
    const worker = new Worker(
      `const { parentPort, workerData } = require("node:worker_threads");
       import(workerData.module).then(({ acquireInstanceLock }) => { acquireInstanceLock(workerData.file, { module: "store/sqlite" }); parentPort.postMessage("held"); });
       parentPort.on("message", () => process.exit(0));`,
      { eval: true, workerData: { module: LOCK_MODULE, file } },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once("message", () => resolve());
        worker.once("error", reject);
      });
      const reason = reasonOf(thrownBy(() => take()));
      expect(reason).toContain(`pid ${process.pid}`);
      expect(reason).toContain("another worker thread");
    } finally {
      await worker.terminate();
    }
  }, 20_000);

  it("refuses a lock file that is no SQLite database, naming the file and saying to delete it", () => {
    writeFileSync(
      lockFile(),
      "this is not a database file, and it is longer than a SQLite header needs to be to look like one",
    );
    const err = thrownBy(() => take());
    expect(err).toMatchObject({ code: "instance-locked", module: "store/sqlite" });
    const reason = reasonOf(err);
    expect(reason).toContain(lockFile());
    expect(reason).toContain("delete");
  });

  it("does not touch the database file", () => {
    writeFileSync(file, "database content");
    take();
    expect(readFileSync(file, "utf8")).toBe("database content");
  });

  it("overwrites the holder record that a killed process left behind", () => {
    writeFileSync(
      infoFile(),
      JSON.stringify({ instanceId: randomUUID(), pid: 4242, host: "other-host", startedAt: new Date().toISOString() }),
    );
    take();
    expect(JSON.parse(readFileSync(infoFile(), "utf8"))).toMatchObject({ pid: process.pid, host: hostname() });
  });
});

describe("the health of an instance lock", () => {
  const CHECK_MS = 5_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  afterEach(() => {
    for (const lock of held.splice(0)) lock.release();
    vi.useRealTimers();
  });

  function check(): void {
    vi.advanceTimersByTime(CHECK_MS);
  }

  it("answers without I/O: a deleted lock file shows only once the next check ran", () => {
    const lock = take();
    rmSync(lockFile());
    rmSync(infoFile());

    expect(lock.health()).toEqual({ ok: true });
    check();
    expect(lock.health()).toMatchObject({ ok: false, restartRequired: true });
  });

  it("checks on one timer that the last release clears", () => {
    const first = take();
    const second = take();
    expect(vi.getTimerCount()).toBe(1);
    first.release();
    expect(vi.getTimerCount()).toBe(1);
    second.release();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a deleted lock file as lost and restart required, and another process can take the lock meanwhile", async () => {
    const lock = take();
    rmSync(lockFile());
    check();

    const health = lock.health();
    expect(health).toMatchObject({ ok: false, restartRequired: true });
    expect(health.ok ? "" : health.reason).toContain("was deleted");
    expect(vi.getTimerCount()).toBe(0);
    expect(await start(holderScript()).line).toBe("won");
  }, 20_000);

  it("reports a replaced lock file as lost and restart required", () => {
    const lock = take();
    const other = join(dir, "other");
    writeFileSync(other, "");
    renameSync(other, lockFile());
    check();

    const health = lock.health();
    expect(health).toMatchObject({ ok: false, restartRequired: true });
    expect(health.ok ? "" : health.reason).toContain("replaced");
  });

  it("reports a holder record of another instance as lost, naming that holder", () => {
    const lock = take();
    writeFileSync(
      infoFile(),
      JSON.stringify({
        instanceId: randomUUID(),
        pid: 4242,
        host: "other-host",
        startedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    check();

    const health = lock.health();
    expect(health).toMatchObject({ ok: false, restartRequired: true });
    expect(health.ok ? "" : health.reason).toContain('host "other-host", pid 4242');
  });

  it("reports a missing holder record as lost and writes nothing", () => {
    const lock = take();
    rmSync(infoFile());
    check();

    const health = lock.health();
    expect(health).toMatchObject({ ok: false, restartRequired: true });
    expect(health.ok ? "" : health.reason).toContain("holder record");
    expect(existsSync(infoFile())).toBe(false);
  });

  it("stays lost, and a release then leaves the files that are not its own alone", () => {
    const lock = take();
    rmSync(lockFile());
    check();
    expect(lock.health().ok).toBe(false);
    writeFileSync(lockFile(), "");
    check();
    expect(lock.health().ok).toBe(false);
    lock.release();
    expect(existsSync(lockFile())).toBe(true);
  });

  it("takes the lock anew after a lost one, and the lost share's release leaves the new lock alone", () => {
    const lost = take();
    rmSync(lockFile());
    check();
    expect(lost.health().ok).toBe(false);

    const fresh = take();
    expect(fresh.health()).toEqual({ ok: true });
    lost.release();

    expect(existsSync(lockFile())).toBe(true);
    expect(fresh.health()).toEqual({ ok: true });
  });

  it("finds a lost lock when a further holder joins before the next check, and refuses it beside another process", async () => {
    take();
    rmSync(lockFile());
    const other = start(holderScript());
    expect(await other.line).toBe("won");
    expect(reasonOf(thrownBy(() => take()))).toContain(String(other.child.pid));
  }, 20_000);

  function noteOf(lock: InstanceLock): string {
    const health = lock.health();
    expect(health.ok).toBe(true);
    return health.ok ? (health.note ?? "") : "";
  }

  it("keeps a lock whose holder record is a directory for a while, and reports nothing once it reads again", () => {
    const lock = take();
    renameSync(infoFile(), join(dir, "aside"));
    mkdirSync(infoFile());
    check();

    expect(noteOf(lock)).toContain("could not be checked");
    expect(noteOf(lock)).toContain(`Remove the directory at ${infoFile()}`);
    check();
    expect(noteOf(lock)).toContain("EISDIR");
    rmdirSync(infoFile());
    renameSync(join(dir, "aside"), infoFile());
    check();
    expect(lock.health()).toEqual({ ok: true });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a lock whose holder record it may not read (skipped as root, who reads every file)",
    () => {
      const lock = take();
      chmodSync(infoFile(), 0o000);
      check();

      expect(noteOf(lock)).toContain("EACCES");
      expect(noteOf(lock)).toContain("read access");
      chmodSync(infoFile(), 0o600);
      check();
      expect(lock.health()).toEqual({ ok: true });
    },
  );

  it("keeps a lock whose holder record is cut off, and still finds the other holder a later read names", () => {
    const lock = take();
    writeFileSync(infoFile(), '{"instanceId": "');
    check();
    expect(noteOf(lock)).toContain("no complete holder record");
    expect(noteOf(lock)).toContain("Restart this process");

    writeFileSync(
      infoFile(),
      JSON.stringify({ instanceId: randomUUID(), pid: 4242, host: "other-host", startedAt: "2026-01-01" }),
    );
    check();
    expect(lock.health()).toMatchObject({ ok: false, restartRequired: true });
  });

  it("keeps a lock whose directory became a file, and says that it could not be checked", () => {
    const nested = join(dir, "data");
    const lock = take(join(nested, "app.db"));
    renameSync(nested, join(dir, "moved"));
    writeFileSync(nested, "");
    check();

    expect(noteOf(lock)).toContain("ENOTDIR");
    rmSync(nested);
    renameSync(join(dir, "moved"), nested);
    check();
    expect(lock.health()).toEqual({ ok: true });
  });

  it("removes the files on release when it is healthy and does not throw when they are gone", () => {
    const lock = take();
    lock.release();
    expect(entries()).toEqual([]);
    expect(() => take().release()).not.toThrow();
  });
});

describe("a heartbeat lock file of Kestrel 6", () => {
  function heartbeat(ageMs: number, extra: Record<string, unknown> = {}): string {
    const at = new Date(Date.now() - ageMs).toISOString();
    const path = `${file}.instance`;
    writeFileSync(
      path,
      JSON.stringify({
        instanceId: randomUUID(),
        pid: 4242,
        host: "other-host",
        startedAt: at,
        heartbeatAt: at,
        ttlMs: 60_000,
        ...extra,
      }),
    );
    return path;
  }

  it("refuses the start while its last heartbeat is younger than its TTL, naming the process, and creates nothing", () => {
    const legacy = heartbeat(5_000);
    const err = thrownBy(() => take());
    expect(err).toMatchObject({ code: "instance-locked", module: "store/sqlite" });
    const reason = reasonOf(err);
    expect(reason).toContain('Kestrel 6: host "other-host", pid 4242');
    expect(reason).toContain(legacy);
    expect(reason).toContain("allowConcurrentProcesses: true");
    expect(entries()).toEqual(["app.db.instance"]);
  });

  it("starts once the last heartbeat is older than its TTL, and leaves the file alone", () => {
    const legacy = heartbeat(61_000);
    take();
    expect(existsSync(lockFile())).toBe(true);
    expect(existsSync(legacy)).toBe(true);
  });

  it("judges the heartbeat by the TTL the file records", () => {
    heartbeat(30_000, { ttlMs: 20_000 });
    take().release();
    heartbeat(30_000, { ttlMs: 120_000 });
    expect(thrownBy(() => take())).toBeInstanceOf(KestrelBootError);
  });

  it("refuses an unreadable file written within a minute and ignores an older one", () => {
    const legacy = `${file}.instance`;
    writeFileSync(legacy, "{ half");
    expect(reasonOf(thrownBy(() => take()))).toContain("unreadable");
    const old = new Date(Date.now() - 120_000);
    utimesSync(legacy, old, old);
    take();
    expect(existsSync(lockFile())).toBe(true);
  });

  function refusesUnreadable(cause: string): void {
    const err = thrownBy(() => take());
    expect(err).toMatchObject({ code: "instance-locked", module: "store/sqlite" });
    const reason = reasonOf(err);
    expect(reason).toContain(`${file}.instance cannot be read`);
    expect(reason).toContain(cause);
    expect(reason).toContain("Kestrel 6");
    expect(reason).toContain("allowConcurrentProcesses: true");
    expect(existsSync(`${file}.instance-lock`)).toBe(false);
  }

  it("refuses the start when a directory stands in its place", () => {
    mkdirSync(`${file}.instance`);
    refusesUnreadable("EISDIR");
  });

  it("refuses the start when it is a symlink that leads to itself", () => {
    symlinkSync(`${file}.instance`, `${file}.instance`);
    refusesUnreadable("ELOOP");
  });

  it("refuses the start when a part of its path is a file", () => {
    writeFileSync(join(dir, "plain"), "");
    file = join(dir, "plain", "app.db");
    refusesUnreadable("ENOTDIR");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses the start when it may not be read (skipped as root, who reads every file)",
    () => {
      chmodSync(heartbeat(5_000), 0o000);
      refusesUnreadable("EACCES");
    },
  );

  it("is not looked at for a database that takes no lock", () => {
    mkdirSync(dir, { recursive: true });
    heartbeat(1_000);
    expect(take(":memory:").health()).toEqual({ ok: true });
  });
});

describe("files of the instance lock that stand in the way of a start", () => {
  function refusal(): string {
    const err = thrownBy(() => take());
    expect(err).toMatchObject({ code: "instance-locked", module: "store/sqlite" });
    return reasonOf(err);
  }

  it("refuses a lock file that cannot be opened, naming it and what to do", () => {
    mkdirSync(lockFile());
    const reason = refusal();
    expect(reason).toContain(`${lockFile()} cannot be opened`);
    expect(reason).toContain("delete");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a lock file it may not write, which would keep nobody off (skipped as root, who writes every file)",
    async () => {
      writeFileSync(lockFile(), "");
      chmodSync(lockFile(), 0o444);
      const reason = refusal();
      expect(reason).toContain(`${lockFile()} cannot be used as a lock`);
      expect(reason).toContain(`delete ${lockFile()} and ${infoFile()}`);
      expect(existsSync(infoFile())).toBe(false);
      expect(await start(holderScript()).line).toBe("lost:instance-locked");
    },
    20_000,
  );

  it("refuses a lock file that is a symlink leading to itself", () => {
    symlinkSync(lockFile(), lockFile());
    const reason = refusal();
    expect(reason).toContain(`${lockFile()} cannot be read (ELOOP`);
    expect(reason).toContain("Remove the symbolic link");
  });

  it("keeps off a process that holds the lock file without having written to it", async () => {
    const holder = start(plainLockScript());
    expect(await holder.line).toBe("won");
    expect(refusal()).toContain("in use by another process");
  }, 20_000);

  it("keeps off a process that only asks for the exclusive transaction, and leaves the lock file empty", async () => {
    take();
    expect(await start(plainLockScript()).line).toBe("lost:ERR_SQLITE_ERROR");
    expect(statSync(lockFile()).size).toBe(0);
    expect(entries()).toEqual(["app.db.instance-lock", "app.db.instance-lock.info"]);
  }, 20_000);

  it("refuses a holder record that cannot be written, and does not keep the lock", () => {
    mkdirSync(infoFile());
    const reason = refusal();
    expect(reason).toContain(`${infoFile()} of the instance lock cannot be written`);
    expect(reason).toContain("EISDIR");

    rmdirSync(infoFile());
    expect(take().health()).toEqual({ ok: true });
  });

  it("names why the holder of a lock is unknown when its record cannot be read", async () => {
    const holder = start(holderScript());
    expect(await holder.line).toBe("won");
    rmSync(infoFile());
    mkdirSync(infoFile());

    const reason = refusal();
    expect(reason).toContain("who holds it is unknown");
    expect(reason).toContain("EISDIR");
  }, 20_000);
});
