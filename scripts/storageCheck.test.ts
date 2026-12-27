import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runStorageCheck, storageMigrations, workspace, workspaceVersion } from "./storageLock.ts";
import { CONTENT_FIXTURE_COLLECTION } from "./storageContentModel.ts";
import { owningPackage, recordStorageShapes } from "./storageRecord.ts";
import {
  LOCK_FILE,
  parseLock,
  serializeLock,
  type MigrationRef,
  type Recording,
  type StorageLock,
} from "./storageShapes.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const lockPath = join(workspace, LOCK_FILE);
let recording: Recording;
let migrations: Record<string, MigrationRef[]>;
let dir: string;

beforeAll(async () => {
  recording = await recordStorageShapes();
  migrations = await storageMigrations();
  dir = tempDir("kestrel-storage-check-");
}, 60_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function nextPatch(version: string): string {
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${(patch ?? 0) + 1}`;
}

function lockCopy(edit: (lock: StorageLock) => void = () => {}): string {
  const path = join(dir, `lock-${Math.random().toString(36).slice(2)}.json`);
  const lock = {
    ...parseLock(readFileSync(lockPath, "utf8")),
    collections: structuredClone(recording),
    additive: [],
    migrated: [],
  };
  edit(lock);
  writeFileSync(path, serializeLock(lock));
  return path;
}

describe("storage-shape lock", () => {
  it("matches the storage shapes the modules record at boot", async () => {
    const report = await runStorageCheck({ recording, migrations });
    expect(
      report.lines.filter((line) => !line.endsWith("collections match") && !line.startsWith("justified: ")),
    ).toEqual([]);
    expect(report.ok).toBe(true);
  });

  it("records an owner for every collection, the fixed content model and none of the tables content-default derives from the example's model", () => {
    expect(Object.values(recording).every((c) => c.package !== "")).toBe(true);
    expect(recording[CONTENT_FIXTURE_COLLECTION]?.package).toBe("content-default");
    for (const derived of ["pages", "redirects", "settings"]) expect(Object.keys(recording)).not.toContain(derived);
    expect(recording.events_queue?.package).toBe("events-queue");
    expect(recording.mfa_factors?.package).toBe("mfa-totp");
    expect(recording.images_variants?.package).toBe("images-default");
  });
});

describe("storage-shape check of a changed recording", () => {
  const changed = (): Recording => {
    const out = structuredClone(recording);
    out.images_variants!.schema.width = { type: "string", unique: false };
    out.images_variants!.columns.width = { type: "TEXT", notNull: false, primaryKey: false };
    out.images_sizes!.schema.label = { type: "string", unique: false };
    out.images_sizes!.columns.label = { type: "TEXT", notNull: false, primaryKey: false };
    return out;
  };
  const added = (): Recording => {
    const out = structuredClone(recording);
    out.images_sizes!.schema.label = { type: "string", unique: false };
    out.images_sizes!.columns.label = { type: "TEXT", notNull: false, primaryKey: false };
    return out;
  };
  const version = (): string => parseLock(readFileSync(lockPath, "utf8")).version;

  it("fails without a migration or an additive entry, naming both changes", async () => {
    const report = await runStorageCheck({ recording: changed(), migrations, lockPath: lockCopy() });
    expect(report.ok).toBe(false);
    expect(report.lines).toEqual([
      expect.stringContaining(
        'collection "images_sizes" (images-default): added field "label" has no storage migration and no additive entry',
      ),
      expect.stringContaining(
        'collection "images_variants" (images-default): changed type "width" (number, REAL -> string, TEXT)',
      ),
    ]);
  });

  it("passes an added field with an additive entry", async () => {
    const path = lockCopy((lock) =>
      lock.additive.push({ collection: "images_sizes", fields: ["label"], note: "optional label" }),
    );
    expect(await runStorageCheck({ recording: added(), migrations, lockPath: path })).toMatchObject({ ok: true });
    expect((await runStorageCheck({ recording: changed(), migrations, lockPath: path })).ok).toBe(false);
  });

  it("passes every change with a migrated entry naming a migration of images-default newer than the lock, and not without the entry", async () => {
    const withMigration = {
      ...migrations,
      "images-default": [
        ...(migrations["images-default"] ?? []),
        { id: "images-default:width-text", introducedIn: nextPatch(version()) },
      ],
    };
    expect((await runStorageCheck({ recording: changed(), migrations: withMigration, lockPath: lockCopy() })).ok).toBe(
      false,
    );
    const path = lockCopy((lock) =>
      lock.migrated.push(
        { collection: "images_sizes", migration: "images-default:width-text" },
        { collection: "images_variants", migration: "images-default:width-text" },
      ),
    );
    const report = await runStorageCheck({ recording: changed(), migrations: withMigration, lockPath: path });
    expect(report.ok).toBe(true);
    expect(report.lines.filter((line) => line.startsWith("justified:"))).toHaveLength(2);
  });

  it("fails when the workspace version is newer than the lock", async () => {
    const report = await runStorageCheck({
      recording,
      migrations,
      lockPath: lockCopy(),
      version: nextPatch(version()),
    });
    expect(report.ok).toBe(false);
    expect(report.lines).toContain(
      `the lock was written for ${version()}, the workspace is at ${nextPatch(version())}; run pnpm storage:check --write`,
    );
  });

  it("--write refuses an unjustified change and leaves the lock as it was", async () => {
    const path = lockCopy();
    const before = readFileSync(path, "utf8");
    const report = await runStorageCheck({ recording: changed(), migrations, lockPath: path, write: true });
    expect(report).toMatchObject({ ok: false, wrote: false });
    expect(report.lines).toHaveLength(3);
    expect(report.lines.at(-1)).toBe(`${LOCK_FILE} was not written`);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("--write refuses a justified change at the lock's version and leaves the lock with its entry", async () => {
    const path = lockCopy((lock) =>
      lock.additive.push({ collection: "images_sizes", fields: ["label"], note: "optional label" }),
    );
    const before = readFileSync(path, "utf8");
    const report = await runStorageCheck({ recording: added(), migrations, lockPath: path, write: true });
    expect(report).toMatchObject({ ok: false, wrote: false });
    expect(report.lines).toEqual([
      expect.stringContaining('collection "images_sizes" (images-default): added field "label"'),
      expect.stringContaining("until the version is bumped"),
      `${LOCK_FILE} was not written`,
    ]);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("--write rewrites a lock whose changes are justified, at the workspace version and without additive entries", async () => {
    const path = lockCopy((lock) =>
      lock.additive.push({ collection: "images_sizes", fields: ["label"], note: "optional label" }),
    );
    const report = await runStorageCheck({
      recording: added(),
      migrations,
      lockPath: path,
      write: true,
      version: nextPatch(version()),
    });
    expect(report).toMatchObject({ ok: true, wrote: true });
    const written = parseLock(readFileSync(path, "utf8"));
    expect(written).toEqual({ version: nextPatch(version()), collections: added(), additive: [], migrated: [] });
    expect(
      (await runStorageCheck({ recording: added(), migrations, lockPath: path, version: nextPatch(version()) })).ok,
    ).toBe(true);
  });

  it("is written for the current workspace version", () => {
    expect(version()).toBe(workspaceVersion());
  });
});

describe("owningPackage", () => {
  const frame = (file: string) => `    at fn (${join(workspace, file)}:10:5)`;

  it("skips persistence-sqlite and the owned-persistence view and names the package of the caller", () => {
    const stack = [
      "Error: ensureCollection",
      "    at record (" + join(workspace, "scripts", "storageRecord.ts") + ":1:1)",
      frame("packages/persistence-sqlite/impl.ts"),
      frame("packages/contracts/src/helpers/persistence.owned.ts"),
      frame("packages/images-default/impl.ts"),
      frame("packages/core/src/boot.ts"),
    ].join("\n");
    expect(owningPackage(stack)).toBe("images-default");
  });

  it("names contracts for a collection a contracts helper defines, reads file URLs, and finds no owner outside the packages", () => {
    expect(
      owningPackage(
        [
          "Error",
          `    at async readStorageVersions (file://${join(workspace, "packages/contracts/src/helpers/shape-migrations.ts")}:324:20)`,
          frame("packages/media-default/impl.ts"),
        ].join("\n"),
      ),
    ).toBe("contracts");
    expect(
      owningPackage(
        ["Error", "    at x (node:internal/process/task_queues:105:5)", frame("scripts/docs.ts")].join("\n"),
      ),
    ).toBeNull();
    expect(
      owningPackage(
        [
          "Error",
          "    at x (node:internal/process/task_queues:105:5)",
          frame("packages/core/src/boot.ts"),
          frame("packages/media-default/impl.ts"),
        ].join("\n"),
      ),
    ).toBeNull();
  });

  it("is what the lock records for the shared storage-version collection", () => {
    expect(recording.kestrel_storage_versions?.package).toBe("contracts");
  });
});
