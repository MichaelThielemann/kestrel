import { DatabaseSync } from "node:sqlite";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { nameLengthFindings } from "./dataNameLength.ts";
import { accountFindings } from "./dataUsernameFold.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

let dir: string;
let file: string;
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-name-length-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function store(users: Array<{ id: string; username: string; roles?: string[] }>): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection("authn_users", {
    username: { type: "string", unique: true },
    passwordHash: "string",
    roles: "json",
    active: "boolean",
    createdAt: "number",
  });
  for (const user of users)
    await db.createOne("authn_users", { roles: [], ...user, passwordHash: "x", active: true, createdAt: 1 });
  db.close();
}

describe("data/name-length", () => {
  it("lists the accounts whose name or role has more than 200 characters, by id and number of characters", async () => {
    const emoji = "\u{1F600}";
    await store([
      { id: "u1", username: "a".repeat(200) },
      { id: "u2", username: "b".repeat(320) },
      { id: "u3", username: emoji.repeat(200), roles: ["editor"] },
      { id: "u4", username: emoji.repeat(201) },
      { id: "u5", username: ` ${"c".repeat(200)}\n` },
      { id: "u6", username: "dora", roles: ["editor", "r".repeat(250)] },
    ]);
    const found = nameLengthFindings(file);
    expect(found).toEqual([
      {
        id: "data/name-length:authn_users",
        rule: "data/name-length",
        severity: "warning",
        tier: "data",
        where: { path: "authn_users" },
        message: `3 account(s) of authn_users have a name or a role of more than 200 characters, which 7.0 takes for no new account: u2 (name of 320 characters), u4 (name of 201 characters), u6 (role of 250 characters). They still sign in with a name of up to 320 characters, but an export fails while there is one`,
        suggestion: "give each account a shorter name or role with authn.updateUser, before or after the update",
        fix: { kind: "none" },
        docs: upgradingDocs("data-name-length"),
      },
    ]);
    expect(accountFindings(file).map((finding) => finding.rule)).toContain("data/name-length");
  });

  it("names the first twenty accounts and the number of the others", async () => {
    await store(
      Array.from({ length: 22 }, (_, at) => ({
        id: `u${String(at).padStart(2, "0")}`,
        username: `${"n".repeat(300)}${at}`,
      })),
    );
    const [found] = nameLengthFindings(file);
    expect(found?.message).toContain("22 account(s)");
    expect(found?.message).toContain("u19 (name of 302 characters), and 2 more.");
    expect(found?.message).not.toContain("u20");
  });

  it("reports nothing without the collection, without its columns or with names that fit", async () => {
    const empty = join(dir, "empty.db");
    new DatabaseSync(empty).close();
    expect(nameLengthFindings(empty)).toEqual([]);
    const other = join(dir, "other.db");
    const db = new DatabaseSync(other);
    db.exec(`CREATE TABLE "authn_users" ("id" TEXT PRIMARY KEY, "email" TEXT)`);
    db.close();
    expect(nameLengthFindings(other)).toEqual([]);
    await store([{ id: "u1", username: "max", roles: ["admin"] }]);
    expect(nameLengthFindings(file)).toEqual([]);
  });
});
