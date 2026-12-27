import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { NewRevision } from "@michaelthielemann/kestrel-contracts/revisions";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createRevisionsDefault, type RevisionsConfig } from "@michaelthielemann/kestrel-revisions-default/impl";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const CONFIG: RevisionsConfig = {
  keep: 50,
  maxSnapshotBytes: 1048576,
  pruneOnWrite: false,
  statusField: "status",
  liveStatuses: ["published"],
  maxLimit: 100,
  workingCopies: [],
};
const saved = (title: string): NewRevision => ({
  collection: "pages",
  documentId: "p1",
  locale: "de",
  author: { id: "u1", name: "alice" },
  kind: "save",
  fields: { title, status: "draft" },
});

describe("a version history an earlier release stored", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("goes on from its head, whose key is joined with U+0000", async () => {
    const dir = tempDir("kestrel-minimal-heads-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const first = createPersistenceSqlite({ file });
    const before = await createRevisionsDefault(CONFIG, { db: first, logger: silentLogger });
    const stored = expectOk(await before.record(saved("A")));
    first.close();
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE revisions_heads SET id = 'pages' || char(0) || 'p1' || char(0) || 'de'").run();
    raw.close();

    const db = createPersistenceSqlite({ file });
    try {
      const revisions = await createRevisionsDefault(CONFIG, { db, logger: silentLogger });
      expect(expectOk(await revisions.list("pages", "p1", "de")).head).toBe(stored.id);
      const next = expectOk(await revisions.record(saved("B")));
      expect(next.parentId).toBe(stored.id);
      expect(expectOk(await revisions.list("pages", "p1", "de")).head).toBe(next.id);
      expect(expectOk(await db.findMany("revisions_heads", {})).items).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("goes on from the head 6.1.0 stored under its own key beside the one of 7.0", async () => {
    const dir = tempDir("kestrel-minimal-heads-");
    dirs.push(dir);
    const file = join(dir, "kestrel.db");
    const first = createPersistenceSqlite({ file });
    const before = await createRevisionsDefault(CONFIG, { db: first, logger: silentLogger });
    const stale = expectOk(await before.record(saved("A")));
    const newest = expectOk(await before.record(saved("B")));
    first.close();
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE revisions_heads SET revisionId = ?, updatedAt = 1").run(stale.id);
    raw
      .prepare(
        "INSERT INTO revisions_heads (id, collection, documentId, locale, revisionId, updatedAt) VALUES ('pages' || char(0) || 'p1' || char(0) || 'de', 'pages', 'p1', 'de', ?, 2)",
      )
      .run(newest.id);
    raw.close();

    const db = createPersistenceSqlite({ file });
    try {
      const revisions = await createRevisionsDefault(CONFIG, { db, logger: silentLogger });
      expect(expectOk(await revisions.list("pages", "p1", "de")).head).toBe(newest.id);
      expect(expectOk(await revisions.prune())).toEqual({ inspected: 2, removed: 0 });
      const next = expectOk(await revisions.record(saved("C")));
      expect(next.parentId).toBe(newest.id);
      expect(expectOk(await revisions.list("pages", "p1", "de")).head).toBe(next.id);
    } finally {
      db.close();
    }
  });
});
