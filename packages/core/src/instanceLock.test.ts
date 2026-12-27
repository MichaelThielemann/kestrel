import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heartbeatLockFile, instanceLockFile } from "./instanceLock.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const LOCK_MODULE = new URL("./instanceLock.ts", import.meta.url).href;

let dir: string;
let file: string;

function lockFile(path: string): string {
  const lockPath = instanceLockFile(path);
  if (lockPath === undefined) throw new Error(`${path} names no lock file`);
  return lockPath;
}

beforeEach(() => {
  dir = realpathSync(tempDir("kestrel-lock-"));
  file = join(dir, "app.db");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("instanceLockFile", () => {
  it("is the database file with .instance-lock appended, next to it", () => {
    expect(lockFile(file)).toBe(`${file}.instance-lock`);
  });

  it("names the same sidecar for every spelling of the same file", () => {
    expect(lockFile(join(dir, ".", "sub", "..", "app.db"))).toBe(lockFile(file));
  });

  it("follows a symlinked database file whose target does not exist yet, so the lock stays the same once it is created", () => {
    mkdirSync(join(dir, "vol"));
    mkdirSync(join(dir, "data"));
    symlinkSync(join("..", "vol", "app.db"), join(dir, "data", "app.db"));
    const before = lockFile(join(dir, "data", "app.db"));
    expect(before).toBe(`${join(dir, "vol", "app.db")}.instance-lock`);
    writeFileSync(join(dir, "vol", "app.db"), "");
    expect(lockFile(join(dir, "data", "app.db"))).toBe(before);
    expect(lockFile(join(dir, "vol", "app.db"))).toBe(before);
  });

  it("resolves .. after a symlinked directory from the link's target, as SQLite opens the file", () => {
    mkdirSync(join(dir, "app", "releases", "7"), { recursive: true });
    mkdirSync(join(dir, "app", "releases", "shared"));
    symlinkSync(join("releases", "7"), join(dir, "app", "current"));
    const spelled = `${dir}/app/current/../shared/db.sqlite`;
    expect(lockFile(spelled)).toBe(`${join(dir, "app", "releases", "shared", "db.sqlite")}.instance-lock`);
    writeFileSync(join(dir, "app", "releases", "shared", "db.sqlite"), "");
    expect(lockFile(spelled)).toBe(`${join(dir, "app", "releases", "shared", "db.sqlite")}.instance-lock`);
  });

  it("resolves .. after a symlinked directory in a relative name from the link's target", () => {
    mkdirSync(join(dir, "app", "releases", "7"), { recursive: true });
    symlinkSync(join("releases", "7"), join(dir, "app", "current"));
    vi.spyOn(process, "cwd").mockReturnValue(join(dir, "app"));
    expect(lockFile("current/../shared/db.sqlite")).toBe(
      `${join(dir, "app", "releases", "shared", "db.sqlite")}.instance-lock`,
    );
  });

  it("names no lock file for an in-memory or temporary database, which takes no lock", () => {
    for (const name of [
      ":memory:",
      "",
      "file::memory:",
      "file::memory:?cache=shared",
      "file:memdb1?mode=memory&cache=shared",
      "file:",
      "file:?mode=ro",
      "file:/scratch?vfs=memdb",
      "file:/var/lib/app/app.db?vfs=memdb",
    ]) {
      expect(instanceLockFile(name)).toBeUndefined();
    }
  });

  it("follows the last of repeated mode and vfs parameters in a file: URI, as SQLite does", () => {
    expect(lockFile(`file:${file}?mode=memory&mode=rwc`)).toBe(`${file}.instance-lock`);
    expect(lockFile(`file:${file}?vfs=memdb&vfs=unix`)).toBe(`${file}.instance-lock`);
    expect(instanceLockFile(`file:${file}?mode=rwc&mode=memory`)).toBeUndefined();
    expect(instanceLockFile(`file:${file}?vfs=unix&vfs=memdb`)).toBeUndefined();
  });

  it("names the same lock for a file: URI with a drive letter as for the drive path itself on Windows", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      expect(lockFile("file:///C:/data/app.db")).toBe(lockFile("C:/data/app.db"));
      expect(lockFile("file://localhost/C:/data/app.db?mode=rwc")).toBe(lockFile("C:/data/app.db"));
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
    expect(process.platform === "win32" || lockFile("file:///C:/data/app.db") === "/C:/data/app.db.instance-lock").toBe(
      true,
    );
  });

  it("follows a symlinked directory whose target does not exist yet", () => {
    symlinkSync("missing", join(dir, "link"));
    expect(lockFile(join(dir, "link", "app.db"))).toBe(`${join(dir, "missing", "app.db")}.instance-lock`);
  });
});

describe("heartbeatLockFile", () => {
  it("is the database file with .instance appended, next to it, and follows the same spellings as the lock file", () => {
    mkdirSync(join(dir, "vol"));
    symlinkSync(join("vol", "app.db"), join(dir, "app.db"));
    expect(heartbeatLockFile(file)).toBe(`${join(dir, "vol", "app.db")}.instance`);
    expect(lockFile(file)).toBe(`${join(dir, "vol", "app.db")}.instance-lock`);
  });

  it("names no file for an in-memory or temporary database", () => {
    for (const name of [":memory:", "", "file::memory:", "file:app.db?mode=memory"])
      expect(heartbeatLockFile(name)).toBeUndefined();
  });
});

describe("instanceLockFile on Windows", () => {
  it("names the lock of a database as the system opens it: .. applies to the name as written, and links are followed in names with forward slashes", () => {
    const links = { "C:\\Users\\me\\proj": "D:\\code\\proj", "C:\\x\\y\\app.db": "other.db", "C:\\a": "E:\\real\\a" };
    const names = ["..\\data\\app.db", "C:/x/y/app.db", "C:\\x\\y\\app.db", "C:/a/b/app.db", "C:\\a\\b\\app.db"];
    const script = join(dir, "windows.mjs");
    writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        `const { instanceLockFile } = await import(${JSON.stringify(LOCK_MODULE)});`,
        'const path = (await import("node:path")).default;',
        'for (const key of ["basename", "dirname", "isAbsolute", "join", "parse", "resolve", "sep"]) path[key] = path.win32[key];',
        `const links = ${JSON.stringify(links)};`,
        'fs.readlinkSync = (link) => { if (Object.hasOwn(links, link)) return links[link]; throw Object.assign(new Error("EINVAL: invalid argument, readlink"), { code: "EINVAL" }); };',
        "fs.realpathSync.native = (name) => { throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${name}'`), { code: \"ENOENT\" }); };",
        "syncBuiltinESMExports();",
        'Object.defineProperty(process, "platform", { value: "win32", configurable: true });',
        'process.cwd = () => "C:\\\\Users\\\\me\\\\proj";',
        `process.stdout.write(JSON.stringify(${JSON.stringify(names)}.map((name) => instanceLockFile(name))));`,
      ].join("\n"),
    );
    const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(run.stderr).toBe("");
    expect(JSON.parse(run.stdout)).toEqual([
      "C:\\Users\\me\\data\\app.db.instance-lock",
      "C:\\x\\y\\other.db.instance-lock",
      "C:\\x\\y\\other.db.instance-lock",
      "E:\\real\\a\\b\\app.db.instance-lock",
      "E:\\real\\a\\b\\app.db.instance-lock",
    ]);
  }, 30_000);
});
