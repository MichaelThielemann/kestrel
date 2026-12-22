import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { databaseLossState } from "@michaelthielemann/kestrel-contracts/helpers/database-file";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "./impl.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("persistence/sqlite once the database files are lost", () => {
  it("refuses writes at once, without waiting for the write lock, and reads once the database file itself is gone", async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kestrel-persistence-lost-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "live.db");
    const db = createPersistenceSqlite({ file });
    cleanups.push(() => db.close());
    expectOk(await db.ensureCollection("notes", { text: "string" }));
    const holder = new DatabaseSync(file);
    cleanups.push(() => holder.close());
    holder.exec("BEGIN IMMEDIATE");
    const loss = databaseLossState(file);
    loss.lost = "the log was removed";
    cleanups.push(() => {
      loss.lost = null;
      loss.replaced = false;
    });
    expect(expectOk(await db.findMany("notes", {})).items).toEqual([]);
    expectOk(await db.findOne("notes", { id: "a" }));
    expectOk(await db.count("notes", {}));
    expectErr(await db.updateOne("notes", "a", { text: "y" }), "TRANSIENT");
    loss.replaced = true;

    const before = performance.now();
    const written = await db.createOne("notes", { id: "a", text: "x" });
    const read = await db.findMany("notes", {});
    const scoped = await db.scope({ pipeline: "p", group: 1 }, async () => "commit");
    await expect(db.checkpoint()).rejects.toThrow("removed or replaced under this process");

    expect(performance.now() - before).toBeLessThan(500);
    expect(expectErr(written, "TRANSIENT").message).toContain("removed or replaced under this process");
    expectErr(read, "TRANSIENT");
    expect(scoped).toMatchObject({ kind: "failed", phase: "begin" });
  });
});
