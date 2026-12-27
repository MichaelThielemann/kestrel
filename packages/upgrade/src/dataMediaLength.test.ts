import { DatabaseSync } from "node:sqlite";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { mediaLengthFindings } from "./dataMediaLength.ts";
import { runDataStep } from "./data.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const EMOJI = "\u{1F600}";

let dir: string;
let file: string;
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-media-length-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function store(
  items: Array<{ id: string; folder?: string; filename?: string; provenance?: unknown; textOrigin?: unknown }>,
): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection("media_items", { filename: "string", folder: "string", provenance: "json", key: "string" });
  for (const item of items)
    await db.createOne("media_items", {
      filename: "a.png",
      folder: "",
      provenance: null,
      key: `media/${item.id}/a.png`,
      ...item,
    });
  db.close();
}

describe("data/media-length", () => {
  it("lists the items with a folder, an AI tool or a file name over the limit, by id, field and number of characters", async () => {
    await store([
      {
        id: "m1",
        folder: "f".repeat(1024),
        filename: "n".repeat(255),
        provenance: { origin: "ai", tool: EMOJI.repeat(200), model: "m" },
      },
      { id: "m2", folder: ` /${"f".repeat(1024)}/ ` },
      { id: "m3", folder: `photos/${"f".repeat(1018)}`, filename: EMOJI.repeat(256) },
      { id: "m4", provenance: { origin: "ai", tool: "t".repeat(201), model: "m".repeat(300) } },
    ]);
    expect(mediaLengthFindings(file)).toEqual([
      {
        id: "data/media-length:media_items",
        rule: "data/media-length",
        severity: "warning",
        tier: "data",
        where: { path: "media_items" },
        message:
          "2 item(s) of media_items have a folder of more than 1024 characters, a file name of more than 255 or an AI tool or model of more than 200, which 7.0 takes for no new value: " +
          "m3 (folder of 1025 characters, filename of 256 characters), m4 (provenance.tool of 201 characters, provenance.model of 300 characters). " +
          "They stay as they are, but an export fails while there is one with a longer folder, tool or model",
        suggestion:
          "give each item a shorter value with media.update, or its folder a shorter name with media.renameFolder, before or after the update",
        fix: { kind: "none" },
        docs: upgradingDocs("data-media-length"),
      },
    ]);
  });

  it("names the first twenty items and the number of the others", async () => {
    await store(
      Array.from({ length: 22 }, (_, at) => ({ id: `m${String(at).padStart(2, "0")}`, folder: "f".repeat(1025) })),
    );
    const [found] = mediaLengthFindings(file);
    expect(found?.message).toContain("22 item(s)");
    expect(found?.message).toContain("m19 (folder of 1025 characters), and 2 more.");
    expect(found?.message).not.toContain("m20");
  });

  it("reports nothing without the collection, without its columns or with values that fit", async () => {
    const empty = join(dir, "empty.db");
    new DatabaseSync(empty).close();
    expect(mediaLengthFindings(empty)).toEqual([]);
    const other = join(dir, "other.db");
    const db = new DatabaseSync(other);
    db.exec(
      `CREATE TABLE "media_items" ("id" TEXT PRIMARY KEY, "folder" TEXT); INSERT INTO "media_items" VALUES ('m1', '${"f".repeat(1025)}'), ('m2', NULL)`,
    );
    db.close();
    expect(mediaLengthFindings(other).map((finding) => finding.message)).toEqual([
      expect.stringContaining("m1 (folder of 1025 characters)"),
    ]);
    await store([{ id: "m1", folder: "photos", provenance: { origin: "human" } }]);
    expect(mediaLengthFindings(file)).toEqual([]);
  });

  it("is part of the data step", async () => {
    await store([{ id: "m1", folder: "f".repeat(1025) }]);
    const { report } = await runDataStep(file, join(import.meta.dirname, ".."));
    expect(report?.findings.map((finding) => finding.rule)).toContain("data/media-length");
  });
});
