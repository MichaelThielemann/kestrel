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

describe("the storage-shape lock", () => {
  const lock = parseLock(readFileSync(join(workspace, LOCK_FILE), "utf8"));
  const locked = new Set(Object.values(lock.collections).map((collection) => collection.package));
  const calling = packagesCallingEnsureCollection();

  it("finds the packages that create collections", () => {
    expect(calling).toEqual(expect.arrayContaining(["images-default", "media-default", "persistence-sqlite"]));
  });

  it.each(calling.filter((name) => EXEMPT[name] === undefined))("holds a collection of %s, whose source calls ensureCollection", (name) => {
    expect(locked.has(name), `${name} calls ensureCollection but no collection of it is in ${LOCK_FILE}; record it in the boots of scripts/storageRecord.ts or name it in EXEMPT with the reason`).toBe(true);
  });

  it("exempts only packages that call ensureCollection and have no locked collection", () => {
    for (const name of Object.keys(EXEMPT)) {
      expect(calling, name).toContain(name);
      expect(locked.has(name), name).toBe(false);
    }
  });
});
