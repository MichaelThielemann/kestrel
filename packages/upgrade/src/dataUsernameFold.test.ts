import { DatabaseSync } from "node:sqlite";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { usernameFoldFindings } from "./dataUsernameFold.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-username-fold-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function store(users: Array<{ id: string; username: string }>): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection("authn_users", {
    username: { type: "string", unique: true },
    passwordHash: "string",
    roles: "json",
    active: "boolean",
    createdAt: "number",
  });
  for (const user of users)
    await db.createOne("authn_users", { ...user, passwordHash: "x", roles: [], active: true, createdAt: 1 });
  db.close();
}

describe("data/username-fold", () => {
  it("lists each group of names that differ only by letter case, Unicode form or surrounding spaces as one error", async () => {
    await store([
      { id: "u1", username: "max" },
      { id: "u2", username: "Max" },
      { id: "u3", username: "Ren\u00e9" },
      { id: "u4", username: " rene\u0301" },
      { id: "u5", username: "eve" },
    ]);
    const found = usernameFoldFindings(file);
    expect(found).toHaveLength(1);
    const [only] = found;
    expect(only?.rule).toBe("data/username-fold");
    expect(only?.severity).toBe("error");
    expect(only?.tier).toBe("data");
    expect(only?.fix).toEqual({ kind: "none" });
    expect(only?.where).toEqual({ path: "authn_users" });
    expect(only?.docs).toBe(upgradingDocs("data-username-fold"));
    expect(only?.message).toContain("2 group(s)");
    for (const name of ['"max" (u1)', '"Max" (u2)', '"Ren\u00e9" (u3)', '" rene\u0301" (u4)'])
      expect(only?.message).toContain(name);
    expect(only?.message).not.toContain("eve");
  });

  it("reports nothing without the collection, without a username column or with distinct names", async () => {
    const empty = join(dir, "empty.db");
    new DatabaseSync(empty).close();
    expect(usernameFoldFindings(empty)).toEqual([]);
    const other = join(dir, "other.db");
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE "authn_users" ("id" TEXT PRIMARY KEY, "email" TEXT)');
    db.close();
    expect(usernameFoldFindings(other)).toEqual([]);
    await store([
      { id: "u1", username: "max" },
      { id: "u2", username: "maxi" },
    ]);
    expect(usernameFoldFindings(file)).toEqual([]);
  });

  it("is part of the data command and sets its exit code to error", async () => {
    const root = tempDir(".tmp-username-fold-test-", join(PROJECT_ROOT, "__fixtures__"));
    projectRoots.push(root);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
    await writeFile(
      join(root, "kestrel.config.ts"),
      'export default { modules: [{ use: "@michaelthielemann/kestrel-authn-multi", config: {} }], triggers: [] };\n',
    );
    await store([
      { id: "u1", username: "max" },
      { id: "u2", username: "MAX" },
    ]);
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/username-fold") ?? [];
    expect(found).toHaveLength(1);
    expect(result.exitCode).toBe(1);
  });
});
