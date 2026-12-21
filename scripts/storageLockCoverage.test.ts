import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCK_FILE, parseLock } from "./storageShapes.ts";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const EXEMPT: Readonly<Record<string, string>> = {
  "persistence-sqlite": "implements ensureCollection; its own tables are created by the module that ensures them",
  upgrade: "reads collections of a database copy and owns none",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === "dist") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

function packagesCallingEnsureCollection(): string[] {
  const packagesDir = join(workspace, "packages");
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => sourceFiles(join(packagesDir, name)).some((file) => readFileSync(file, "utf8").includes("ensureCollection(")))
    .sort();
}

function ownedBy(name: string, collection: string): boolean {
  return sourceFiles(join(workspace, "packages", name)).some((file) => readFileSync(file, "utf8").includes(`"${collection}"`));
}

describe("the storage-shape lock", () => {
  const lock = parseLock(readFileSync(join(workspace, LOCK_FILE), "utf8"));
  const locked = new Set(Object.values(lock.collections).map((collection) => collection.package));
  const calling = packagesCallingEnsureCollection();
  const newCollections = lock.additive.filter((entry) => entry.fields === undefined).map((entry) => entry.collection);
  const covered = (name: string): boolean => locked.has(name) || newCollections.some((collection) => ownedBy(name, collection));

  it("finds the packages that create collections", () => {
    expect(calling).toEqual(expect.arrayContaining(["images-default", "media-default", "persistence-sqlite"]));
  });

  it.each(calling.filter((name) => EXEMPT[name] === undefined))("holds a collection of %s, whose source calls ensureCollection", (name) => {
    expect(covered(name), `${name} calls ensureCollection but no collection of it is in ${LOCK_FILE}, and no new-collection entry of "additive" names one it owns; record it in the boots of scripts/storageRecord.ts, add such an entry or name it in EXEMPT with the reason`).toBe(true);
  });

  it("exempts only packages that call ensureCollection and are not covered otherwise", () => {
    for (const name of Object.keys(EXEMPT)) {
      expect(calling, name).toContain(name);
      expect(covered(name), name).toBe(false);
    }
  });

  it("counts a package as covered by a new-collection entry that names a collection its source holds", () => {
    expect(newCollections).toContain("inbox_messages");
    expect(ownedBy("inbox-default", "inbox_messages")).toBe(true);
    expect(ownedBy("media-default", "inbox_messages")).toBe(false);
    expect(covered("inbox-default")).toBe(true);
  });
});
