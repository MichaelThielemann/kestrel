import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { labelledIds, STORAGE_MIGRATION, UNRELEASED } from "./changelogLabels.ts";
import { storageMigrations, workspace } from "./storageLock.ts";
import type { MigrationRef } from "./storageShapes.ts";

const changelog = readFileSync(join(workspace, "CHANGELOG.md"), "utf8");
let migrations: MigrationRef[];

beforeAll(async () => {
  migrations = Object.values(await storageMigrations()).flat();
}, 60_000);

describe("labelledIds", () => {
  const sample = [
    "# Changelog",
    "## Unreleased",
    "- Storage migration: a-default:next",
    "## 6.1.0 – 2026-12-01",
    "### Added",
    "- `a-default`: converts rows.",
    "  - Storage migration: `a-default:rows`",
    "  - Upgrade rule: modules-a-option",
    "Storage migration: b-default:keys",
    "- A Storage migration: c-default:inline is prose, not a line of its own.",
    "## 6.0.0 – 2026-11-16",
  ].join("\n");

  it("collects the ids of each label per release section", () => {
    const ids = labelledIds(sample, [STORAGE_MIGRATION, "Upgrade rule"]);
    expect([...ids.keys()]).toEqual([UNRELEASED, "6.1.0", "6.0.0"]);
    expect(ids.get(UNRELEASED)?.get(STORAGE_MIGRATION)).toEqual(["a-default:next"]);
    expect(ids.get("6.1.0")?.get(STORAGE_MIGRATION)).toEqual(["a-default:rows", "b-default:keys"]);
    expect(ids.get("6.1.0")?.get("Upgrade rule")).toEqual(["modules-a-option"]);
    expect(ids.get("6.0.0")?.get(STORAGE_MIGRATION)).toEqual([]);
  });

  it("ignores a label it was not asked for", () => {
    expect(labelledIds(sample, [STORAGE_MIGRATION]).get("6.1.0")).toEqual(
      new Map([[STORAGE_MIGRATION, ["a-default:rows", "b-default:keys"]]]),
    );
  });
});

describe("CHANGELOG storage migrations", () => {
  const sections = labelledIds(changelog, [STORAGE_MIGRATION]);

  it("finds the storage migrations of the packages", () => {
    expect(migrations.map((m) => m.id)).toEqual(
      expect.arrayContaining(["media-default:id-key-layout", "images-default:variant-slots"]),
    );
  });

  it("names every storage migration in the section of the release that introduces it, or under Unreleased before that release has a section", () => {
    const missing = migrations
      .map((m) => ({ ...m, section: sections.has(m.introducedIn) ? m.introducedIn : UNRELEASED }))
      .filter((m) => !(sections.get(m.section)?.get(STORAGE_MIGRATION) ?? []).includes(m.id))
      .map(
        (m) =>
          `${m.id} (introduced in ${m.introducedIn}) needs a line "${STORAGE_MIGRATION}: ${m.id}" under "## ${m.section}"`,
      );
    expect(missing).toEqual([]);
  });

  it("names only storage migrations that exist", () => {
    const known = new Set(migrations.map((m) => m.id));
    const unknown = [...sections].flatMap(([section, labels]) =>
      (labels.get(STORAGE_MIGRATION) ?? []).filter((id) => !known.has(id)).map((id) => `${section}: ${id}`),
    );
    expect(unknown).toEqual([]);
  });
});
