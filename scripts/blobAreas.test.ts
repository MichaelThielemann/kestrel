import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { ROOT } from "./upgradeFixtureCopy.ts";

interface Area {
  prefix: string;
  role: string;
}

interface Entry {
  default: { requires?: readonly { name: string }[]; optional?: readonly { name: string }[] };
  blobAreas?: (config: unknown) => Area[];
}

const PACKAGES = join(ROOT, "packages");

async function blobstoreModules(): Promise<Map<string, Entry>> {
  const found = new Map<string, Entry>();
  for (const name of readdirSync(PACKAGES).sort()) {
    const file = join(PACKAGES, name, "module.ts");
    if (!existsSync(file)) continue;
    const entry = boundaryCast<Entry>(await import(file), "host");
    if ([...(entry.default.requires ?? []), ...(entry.default.optional ?? [])].some((contract) => contract.name === "blobstore@1")) found.set(name, entry);
  }
  return found;
}

const CONFIGS: Record<string, unknown> = {
  "backup-blobstore": { file: "site.db", source: "snapshot.db", key: "copies/site.db" },
  "delivery-static": { types: { pages: {} }, prefix: "www/" },
  "images-default": { prefix: "pictures/", publicPath: "/files", publicCopy: { prefix: "www/" } },
  "media-default": { prefix: "originals/", publicPath: "/files", publicCopy: { prefix: "www/" } },
  "redirects-default": { prefix: "rules/", key: "moved.json" },
  "replication-sqlite": { file: "site.db", siteId: "example", prefix: "database/" },
  "transfer-default": { prefix: "exchange/" },
};

describe("blobAreas", () => {
  it("is exported by the main entry of every module that takes a blob store", async () => {
    const modules = await blobstoreModules();
    expect([...modules.keys()]).toEqual(Object.keys(CONFIGS));
    expect([...modules].filter(([, entry]) => typeof entry.blobAreas !== "function").map(([name]) => name)).toEqual([]);
  });

  it("names the areas of the configured prefixes with what the files there are to a backup", async () => {
    const modules = await blobstoreModules();
    const areas = Object.fromEntries([...modules].map(([name, entry]) => [name, entry.blobAreas?.(CONFIGS[name])]));
    expect(areas).toEqual({
      "backup-blobstore": [{ prefix: "copies/site.db", role: "derived" }],
      "delivery-static": [{ prefix: "www/", role: "delivery" }],
      "images-default": [{ prefix: "pictures/", role: "derived" }, { prefix: "www/files/", role: "delivery" }],
      "media-default": [{ prefix: "originals/", role: "originals" }, { prefix: "www/files/", role: "delivery" }],
      "redirects-default": [{ prefix: "rules/moved.json", role: "delivery" }],
      "replication-sqlite": [{ prefix: "database/", role: "replica" }],
      "transfer-default": [{ prefix: "exchange/", role: "transient" }],
    });
  });

  it("reads only the settings that say where files are, so a machine that lacks another setting of the server still gets the areas", async () => {
    const modules = await blobstoreModules();
    const placing = ["prefix", "key", "publicPath", "publicCopy"];
    for (const [name, entry] of modules) {
      const config = boundaryCast<Record<string, unknown>>(CONFIGS[name], "host");
      const alone = Object.fromEntries(Object.entries(config).filter(([setting]) => placing.includes(setting)));
      expect(entry.blobAreas?.({ ...alone, siteId: undefined, storageMigrations: "unknown" }), name).toEqual(entry.blobAreas?.(config));
      expect(() => entry.blobAreas?.({ ...alone, prefix: 5, key: 5 }), name).toThrow();
    }
  });

  it("names no public copy area for a module that writes none", async () => {
    const modules = await blobstoreModules();
    expect(modules.get("media-default")?.blobAreas?.({})).toEqual([{ prefix: "media/", role: "originals" }]);
    expect(modules.get("images-default")?.blobAreas?.({})).toEqual([{ prefix: "media-variants/", role: "derived" }]);
  });
});
