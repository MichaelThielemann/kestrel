import type * as Fs from "node:fs";
import {
  chmodSync,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createPersistenceSqlite, type PersistenceSqlite } from "./impl.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    fchmodSync: vi.fn(actual.fchmodSync),
    fstatSync: vi.fn(actual.fstatSync),
    lstatSync: vi.fn(actual.lstatSync),
    statSync: vi.fn(actual.statSync),
  };
});

const posix = process.platform !== "win32";
let umask = 0;
beforeAll(() => {
  umask = process.umask(0o022);
});
afterAll(() => {
  process.umask(umask);
});

beforeEach(async () => {
  const actual = (await vi.importActual<typeof Fs>("node:fs")).statSync;
  const run = [tmpdir(), realpathSync(tmpdir())].map((dir) => `${dir}${sep}`);
  vi.mocked(statSync).mockImplementation(
    boundaryCast<typeof statSync>((path: string, options?: Fs.StatSyncOptions) => {
      const stats = actual(path, options);
      const above = run.some((dir) => dir.startsWith(path.endsWith(sep) ? path : `${path}${sep}`));
      return stats !== undefined && above ? Object.assign(stats, { mode: Number(stats.mode) | 0o001 }) : stats;
    }, "host"),
  );
});

const open: PersistenceSqlite[] = [];
const instances: Array<Parameters<NonNullable<typeof module.teardown>>[0]> = [];
afterEach(async () => {
  for (const db of open.splice(0)) db.close();
  for (const instance of instances.splice(0)) await module.teardown?.(instance);
  const actual = await vi.importActual<typeof Fs>("node:fs");
  vi.mocked(fchmodSync).mockImplementation(actual.fchmodSync);
  vi.mocked(fstatSync).mockImplementation(actual.fstatSync);
  vi.mocked(lstatSync).mockImplementation(actual.lstatSync);
  vi.mocked(statSync).mockImplementation(actual.statSync);
  vi.restoreAllMocks();
});

const mode = (path: string): number => statSync(path).mode & 0o777;

function directory(permissions = 0o755): string {
  const dir = join(realpathSync(tempDir("kestrel-modes-")), "data");
  mkdirSync(dir);
  chmodSync(dirname(dir), 0o755);
  chmodSync(dir, permissions);
  return dir;
}

function existing(file: string, permissions: number): string {
  writeFileSync(file, "");
  chmodSync(file, permissions);
  return file;
}

async function written(file: string): Promise<PersistenceSqlite> {
  const db = createPersistenceSqlite({ file });
  open.push(db);
  await db.ensureCollection("notes", { title: { type: "string" } });
  await db.createOne("notes", { title: "one" });
  return db;
}

interface Seen {
  message: string;
  code: unknown;
  hint: string;
}

async function warnings(file: string): Promise<Seen[]> {
  const seen: Seen[] = [];
  const logger = {
    ...silentLogger,
    warn: (message: string, data?: Record<string, unknown>) =>
      seen.push({ message, code: data?.["code"], hint: String(data?.["hint"]) }),
  };
  const deps: Deps = {
    get: () => {
      throw new Error("none");
    },
    find: () => undefined,
    logger,
    root: dirname(file),
    eventTriggers: [],
  };
  instances.push(await module.setup(module.configSchema.parse({ file }), deps));
  return seen;
}

describe.skipIf(!posix)("permissions of the database files", () => {
  it("creates the database, its log and its index for the owner only and leaves the directory as the mask makes it", async () => {
    const file = join(tempDir("kestrel-modes-"), "made", "kestrel.db");
    await written(file);
    for (const suffix of ["", "-wal", "-shm"]) expect(mode(file + suffix), suffix).toBe(0o600);
    expect(mode(dirname(file))).toBe(0o755);
  });

  it("lets the group read and write new files where the directory lets the group write", async () => {
    const file = join(directory(0o770), "kestrel.db");
    await written(file);
    for (const suffix of ["", "-wal", "-shm"]) expect(mode(file + suffix), suffix).toBe(0o660);
  });

  it("creates the target of a dangling link for the owner only", async () => {
    const dir = directory();
    symlinkSync(join(dir, "real.db"), join(dir, "kestrel.db"));
    await written(join(dir, "kestrel.db"));
    expect(mode(join(dir, "real.db"))).toBe(0o600);
  });

  it("creates the file of a file: URI for the owner only", async () => {
    const file = join(directory(), "uri.db");
    const cwd = process.cwd();
    process.chdir(dirname(file));
    try {
      await written(pathToFileURL(file).href);
    } finally {
      process.chdir(cwd);
    }
    expect(mode(file)).toBe(0o600);
  });

  it("leaves an existing database as it is", async () => {
    const file = existing(join(directory(), "kestrel.db"), 0o644);
    await written(file);
    expect(mode(file)).toBe(0o644);
  });

  it("writes a snapshot for the owner only and keeps the group bits of the one it replaces", async () => {
    const dir = directory();
    const db = await written(join(dir, "kestrel.db"));
    const copy = join(dir, "copy.db");
    await db.snapshot(copy);
    expect(mode(copy)).toBe(0o600);
    chmodSync(copy, 0o644);
    await db.snapshot(copy);
    expect(mode(copy)).toBe(0o640);
  });

  it("leaves no empty snapshot behind a failed one", async () => {
    const dir = directory();
    const db = await written(join(dir, "kestrel.db"));
    const copy = join(dir, "copy.db");
    await expect(
      db.scope({ pipeline: "example", group: 1 }, async () => {
        await db.snapshot(copy);
        return "commit";
      }),
    ).rejects.toThrow();
    expect(existsSync(copy)).toBe(false);
  });

  it("starts where the file system refuses a change of permissions", async () => {
    vi.mocked(fchmodSync).mockImplementation(() => {
      throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" });
    });
    const file = join(directory(0o770), "kestrel.db");
    await written(file);
    expect(mode(file)).toBe(0o600);
  });
});

describe("the warning about database files other users can read", () => {
  it.skipIf(!posix)("names the files and the fix once, for a file every directory leads to", async () => {
    const file = existing(join(directory(), "kestrel.db"), 0o644);
    const previous = existing(`${file}.previous-20260101T000000000Z`, 0o604);
    existing(`${file}.restore-marker`, 0o644);
    const seen = await warnings(file);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.code).toBe("database-readable-by-others");
    expect(seen[0]?.message).toContain(file);
    expect(seen[0]?.message).toContain("password hashes");
    expect(seen[0]?.hint).toContain("chmod o-rwx");
    expect(seen[0]?.hint).toContain(previous);
    expect(seen[0]?.hint).not.toContain("restore-marker");
    expect(mode(file)).toBe(0o644);
  });

  it.skipIf(!posix)(
    "counts the copies a restore or a rebuild leaves and no other file beside the database",
    async () => {
      const file = existing(join(directory(), "kestrel.db"), 0o600);
      for (const marker of [
        ".restored-at",
        ".restore-marker",
        ".restore-staged",
        ".restore-staged.tmp",
        ".lost",
        ".instance-lock.info",
        ".restore-notes",
      ])
        existing(file + marker, 0o644);
      expect(await warnings(file)).toEqual([]);
      const copies = [
        ".restore",
        ".restore.part",
        ".restore.0a1b2c3d.part",
        ".restore-pending",
        ".restore-pending.part",
        ".restore-incoming",
        ".restore-rejected-20260101T000000000Z",
        ".restore-superseded-20260101T000000000Z",
        ".previous-20260101T000000000Z-wal",
        ".detached-20260101T000000000Z-wal",
        ".moving-20260101T000000000Z-wal",
        ".rebuilding",
        ".rebuilding.part",
        ".part",
      ].map((ending) => existing(file + ending, 0o644));
      const seen = await warnings(file);
      for (const copy of copies) expect(seen[0]?.hint.split(" ")).toContain(copy);
    },
  );

  it.skipIf(!posix)("looks beside the link of a database too, where the prepared files are", async () => {
    const real = existing(join(directory(), "real.db"), 0o600);
    const link = join(directory(), "kestrel.db");
    symlinkSync(real, link);
    const prepared = existing(`${link}.restore-incoming`, 0o644);
    const previous = existing(`${real}.previous-20260101T000000000Z`, 0o644);
    const [warning] = await warnings(link);
    expect(warning?.hint.split(" ").slice(2).sort()).toEqual([prepared, previous].sort());
  });

  it.skipIf(!posix)("names a file once that a linked data directory reaches by two paths", async () => {
    const real = directory();
    existing(join(real, "kestrel.db"), 0o644);
    const link = join(dirname(directory()), "linked");
    symlinkSync(real, link);
    const [warning] = await warnings(join(link, "kestrel.db"));
    expect(warning?.hint).toBe(`chmod o-rwx ${join(real, "kestrel.db")}`);
  });

  it.skipIf(!posix)("starts where a file beside the database cannot be looked at", async () => {
    const file = existing(join(directory(), "kestrel.db"), 0o644);
    vi.mocked(lstatSync).mockImplementation(() => {
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    expect(await warnings(file)).toEqual([]);
  });

  it.skipIf(!posix)("stays silent for group access, and for an open file behind a closed directory", async () => {
    expect(await warnings(existing(join(directory(), "kestrel.db"), 0o660))).toEqual([]);
    expect(await warnings(existing(join(directory(0o750), "kestrel.db"), 0o644))).toEqual([]);
  });

  it.skipIf(!posix)("says that the volume keeps no permissions when a new file cannot be private", async () => {
    const file = existing(join(directory(), "kestrel.db"), 0o644);
    const actual = (await vi.importActual<typeof Fs>("node:fs")).fstatSync;
    vi.mocked(fstatSync).mockImplementation(
      boundaryCast<typeof fstatSync>((fd: number) => Object.assign(actual(fd), { mode: 0o100755 }), "host"),
    );
    const seen = await warnings(file);
    expect(seen.map((warning) => warning.code)).toEqual(["database-permissions-not-kept"]);
    expect(seen[0]?.hint).toContain("mount");
  });

  it("says nothing on Windows and for a database in memory", async () => {
    const file = existing(join(directory(), "kestrel.db"), 0o644);
    expect(await warnings(":memory:")).toEqual([]);
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(await warnings(file)).toEqual([]);
  });
});
