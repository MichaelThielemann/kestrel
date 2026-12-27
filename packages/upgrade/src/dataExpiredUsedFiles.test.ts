import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { expiredUsedFileFindings } from "./dataExpiredUsedFiles.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000 * DAY;

let dir: string;
let file: string;
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-expired-files-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function store(
  files: Array<{ id: string; status?: string; days: number }>,
  used: Array<[file: string, by: string]>,
): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection("media_items", {
    filename: "string",
    key: "string",
    status: "string",
    trashedAt: "number",
    updatedAt: "number",
  });
  await db.ensureCollection("references_index", {
    fromType: "string",
    fromId: "string",
    toTarget: "string",
    toId: "string",
  });
  for (const { id, status = "trashed", days } of files)
    await db.createOne("media_items", {
      id,
      filename: `${id}.jpg`,
      key: `media/${id}/${id}.jpg`,
      status,
      trashedAt: NOW - days * DAY,
    });
  for (const [toId, fromId] of used)
    await db.createOne("references_index", { fromType: "pages", fromId, toTarget: "media", toId });
  db.close();
}

describe("data/expired-used-files", () => {
  it("names each used file in the trash whose time is over, with how many documents use it", async () => {
    await store(
      [
        { id: "m1", days: 30 },
        { id: "m2", days: 29 },
        { id: "m3", days: 90 },
        { id: "m4", days: 90, status: "ready" },
        { id: "m5", days: 40 },
      ],
      [
        ["m1", "p1"],
        ["m1", "p1"],
        ["m1", "p2"],
        ["m2", "p1"],
        ["m4", "p1"],
        ["m5", "p3"],
      ],
    );
    expect(expiredUsedFileFindings(file, undefined, NOW)).toEqual([
      {
        id: "data/expired-used-files:media_items",
        rule: "data/expired-used-files",
        severity: "warning",
        tier: "data",
        where: { path: "media_items" },
        message:
          "2 used file(s) are in the trash for longer than 30 days, so the first run of a pipeline that purges expired files without references.dropReferenced deletes them for good: m1.jpg (m1, used by 2), m5.jpg (m5, used by 1). The places that use them stay broken then",
        suggestion:
          "restore the files that are still needed before the update, or raise trashRetentionDays of media-default",
        fix: { kind: "none" },
        docs: upgradingDocs("data-expired-used-files"),
      },
    ]);
  });

  it("reads the retention time of the project", async () => {
    await store([{ id: "m1", days: 30 }], [["m1", "p1"]]);
    expect(expiredUsedFileFindings(file, { trashRetentionDays: 31 }, NOW)).toEqual([]);
    expect(expiredUsedFileFindings(file, { trashRetentionDays: 7 }, NOW)).toMatchObject([
      { message: expect.stringContaining("longer than 7 days") as unknown },
    ]);
  });

  it("says nothing without the tables of media-default or of the reference index", () => {
    createPersistenceSqlite({ file }).close();
    expect(expiredUsedFileFindings(file, undefined, NOW)).toEqual([]);
  });

  it("is part of the data step", async () => {
    await store([{ id: "m1", days: 990 }], [["m1", "p1"]]);
    const { report } = await runDataStep(file, join(import.meta.dirname, ".."));
    expect(report?.findings.map((finding) => finding.rule)).toContain("data/expired-used-files");
  });
});
