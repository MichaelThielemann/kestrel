import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { loadConfig } from "@michaelthielemann/kestrel/load";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import type { CheckReport } from "../src/commands/check.ts";
import { copyProject, FIXTURES, MINIMAL, removeDir, runCli } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const FIXTURE = join(FIXTURES, "model-check");

async function storedDatabase(dir: string, fields: Record<string, string>): Promise<string> {
  const file = join(dir, "stored.db");
  const db = createPersistenceSqlite({ file });
  await createContentDefault(
    { types: { article: { kind: "multi", fields: boundaryCast<Record<string, "text">>(fields, "host") } } },
    db,
  );
  db.close();
  return file;
}

function listing(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => statSync(join(dir, name)).isFile())
      .map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(join(dir, name)))
          .digest("hex"),
      ]),
  );
}

const report = (stdout: string): CheckReport => boundaryCast<CheckReport>(JSON.parse(stdout), "json");

describe("kestrel check --db", { timeout: 60_000 }, () => {
  it("reports a field the stored model has and the config no longer declares as an error under db.problems, and leaves the file alone", async () => {
    const dir = copyProject(FIXTURE, "check-db");
    dirs.push(dir);
    const file = await storedDatabase(dir, { title: "text", summary: "text", legacy: "text" });
    const before = listing(dir);
    const result = await runCli(["check", "--json", "--root", dir, "--db", file]);
    expect(result.code).toBe(1);
    const parsed = report(result.stdout);
    expect(parsed.db?.file).toBe(file);
    expect(parsed.db?.problems).toEqual([
      expect.objectContaining({
        check: "model-field-removed",
        module: "content/default",
        severity: "error",
        stopsDeploy: true,
      }),
    ]);
    expect(parsed.warnings.filter((w) => w.code === "module-warning")).toEqual([]);
    expect(listing(dir)).toEqual(before);
    const human = await runCli(["check", "--root", dir, "--db", file]);
    expect(human.stdout).toMatch(/^error +model-field-removed.*\n +content\/default: .*\n +hint: declare it again/m);
  });

  it("passes when the stored model matches the config", async () => {
    const dir = copyProject(FIXTURE, "check-db-ok");
    dirs.push(dir);
    const file = await storedDatabase(dir, { title: "text", summary: "text" });
    const result = await runCli(["check", "--json", "--root", dir, "--db", file]);
    expect(result.code).toBe(0);
    expect(report(result.stdout).db).toEqual({ file, problems: [] });
  });

  it("reports nothing without --db, where the database is a fresh scratch one", async () => {
    const dir = copyProject(FIXTURE, "check-nodb");
    dirs.push(dir);
    const result = await runCli(["check", "--json", "--root", dir]);
    expect(result.code).toBe(0);
    const parsed = report(result.stdout);
    expect(parsed.db).toBeUndefined();
    expect(parsed.warnings).toEqual([]);
  });

  it("names a migration the database lacks as a warning, and only with --db", async () => {
    const dir = copyProject(MINIMAL, "check-db-migration");
    dirs.push(dir);
    const { modules } = await loadConfig(join(MINIMAL, "kestrel.config.ts"));
    const model = boundaryCast<ContentModel>(
      modules.find(({ use }) => use === "@michaelthielemann/kestrel-content-default")?.config,
      "host",
    );
    const file = join(dir, "stored.db");
    const db = createPersistenceSqlite({ file });
    expectOk(await (await createContentDefault(model, db)).create("news", { title: "Opening", status: "draft" }));
    db.close();
    const notApplied = (stdout: string) =>
      report(stdout).warnings.filter(
        (warning) => warning.code === "module-warning" && warning.check === "migration-not-applied",
      );
    expect(notApplied((await runCli(["check", "--json", "--root", dir, "--db", file])).stdout)).toEqual([
      expect.objectContaining({
        module: "migrations/default",
        message: expect.stringContaining("(pages)") as unknown,
        hint: expect.stringContaining("migrations.apply") as unknown,
      }),
    ]);
    expect(notApplied((await runCli(["check", "--json", "--root", dir])).stdout)).toEqual([]);
  });

  it("exits 2 for a path that is not a file", async () => {
    const dir = copyProject(FIXTURE, "check-db-missing");
    dirs.push(dir);
    mkdirSync(join(dir, "folder"));
    expect((await runCli(["check", "--root", dir, "--db", join(dir, "absent.db")])).code).toBe(2);
    expect((await runCli(["check", "--root", dir, "--db", join(dir, "folder")])).code).toBe(2);
    expect(statSync(join(dir, "folder")).isDirectory()).toBe(true);
  });

  it("exits 2 when the project's persistence is not persistence-sqlite", async () => {
    const dir = copyProject(FIXTURE, "check-db-other");
    dirs.push(dir);
    const file = await storedDatabase(dir, { title: "text" });
    renameSync(join(dir, "other-persistence.config.ts"), join(dir, "kestrel.config.ts"));
    const result = await runCli(["check", "--root", dir, "--db", file]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("persistence-sqlite");
  });
});
