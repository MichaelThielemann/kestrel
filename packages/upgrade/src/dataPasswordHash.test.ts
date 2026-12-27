import { DatabaseSync } from "node:sqlite";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkPasswordHash, hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { passwordHashFindings } from "./dataPasswordHash.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-password-hash-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

const THREE_PART = hashPassword("a long enough password", { format: "scrypt" });
const SCRYPT2 = hashPassword("a long enough password");
const FURTHER_PARTS = `${THREE_PART}$extra$parts`;
const NOT_HEX = `scrypt$not-hex$${THREE_PART.split("$")[2]}`;

async function store(
  users: Array<{ id: string; username: string; passwordHash: string }>,
  target = file,
): Promise<void> {
  const db = createPersistenceSqlite({ file: target });
  await db.ensureCollection("authn_users", {
    username: "string",
    passwordHash: "string",
    roles: "json",
    active: "boolean",
    createdAt: "number",
  });
  for (const user of users) await db.createOne("authn_users", { ...user, roles: [], active: true, createdAt: 1 });
  db.close();
}

function emptyDatabase(): string {
  const target = join(dir, "empty.db");
  new DatabaseSync(target).close();
  return target;
}

describe("data/password-hash", () => {
  it("lists an account whose hash has more than three parts, by user name and id and without the hash", async () => {
    await store([
      { id: "u1", username: "alice", passwordHash: THREE_PART },
      { id: "u2", username: "bob", passwordHash: FURTHER_PARTS },
      { id: "u3", username: "carol", passwordHash: SCRYPT2 },
    ]);
    const found = passwordHashFindings(file);
    expect(found).toHaveLength(1);
    const [only] = found;
    expect(only?.rule).toBe("data/password-hash");
    expect(only?.severity).toBe("error");
    expect(only?.tier).toBe("data");
    expect(only?.fix).toEqual({ kind: "none" });
    expect(only?.where).toEqual({ path: "authn_users" });
    expect(only?.docs).toBe(upgradingDocs("data-password-hash"));
    expect(only?.message).toContain("1 account(s)");
    expect(only?.message).toContain("bob (u2)");
    expect(only?.message).not.toContain("alice");
    expect(only?.message).not.toContain("carol");
    expect(`${only?.message} ${only?.suggestion}`).not.toContain(FURTHER_PARTS.split("$")[1]);
    expect(only?.suggestion).toContain("authn.setPassword");
  });

  it("gives the verdict of the check the authn modules use, so a hash it accepts is never listed", async () => {
    const hashes = [
      THREE_PART,
      SCRYPT2,
      FURTHER_PARTS,
      NOT_HEX,
      "scrypt$ab$cd",
      "plain text",
      "",
      "scrypt2$1$2$3$ab$cd",
    ];
    await store(hashes.map((passwordHash, index) => ({ id: `u${index}`, username: `user${index}`, passwordHash })));
    const named = passwordHashFindings(file)
      .map((f) => f.message)
      .join("\n");
    hashes.forEach((hash, index) => {
      const checked = checkPasswordHash(hash);
      expect(named.includes(`user${index} (`), hash).toBe(!checked.ok && checked.kind === "unusable");
    });
  });

  it("lists an account whose hash already failed on 6.x as a warning that says so, and keeps the error for the rest", async () => {
    await store([
      { id: "u1", username: "alice", passwordHash: NOT_HEX },
      { id: "u2", username: "bob", passwordHash: FURTHER_PARTS },
      { id: "u3", username: "carol", passwordHash: "scrypt$ab$cd" },
      { id: "u4", username: "dave", passwordHash: `scrypt$ab$cd$extra` },
    ]);
    const found = passwordHashFindings(file);
    expect(found.map((f) => [f.rule, f.severity, f.fix.kind])).toEqual([
      ["data/password-hash", "error", "none"],
      ["data/password-hash", "warning", "none"],
    ]);
    expect(new Set(found.map((f) => f.id)).size).toBe(2);
    const [error, warning] = found;
    expect(error?.message).toContain("1 account(s)");
    expect(error?.message).toContain("bob (u2)");
    expect(error?.message).toContain("cannot sign in from 7.0");
    expect(error?.message).not.toMatch(/alice|carol|dave/);
    expect(warning?.message).toContain("3 account(s)");
    for (const name of ["alice (u1)", "carol (u3)", "dave (u4)"]) expect(warning?.message).toContain(name);
    expect(warning?.message).not.toContain("bob");
    expect(warning?.message).toContain("already fail to sign in on 6.x");
    expect(warning?.message).not.toContain("from 7.0");
    expect(warning?.docs).toBe(upgradingDocs("data-password-hash"));
  });

  it("counts the reasons and names at most twenty accounts", async () => {
    await store(
      Array.from({ length: 25 }, (_, index) => ({
        id: `id${index}`,
        username: `user${String(index).padStart(2, "0")}`,
        passwordHash: FURTHER_PARTS,
      })),
    );
    const message = passwordHashFindings(file)[0]?.message ?? "";
    expect(message).toContain("25 account(s)");
    expect(message).toContain("a scrypt hash has three parts: 25");
    expect(message).toContain("user19 (id19)");
    expect(message).not.toContain("user20 (");
    expect(message).toContain("and 5 more");
  });

  it("reports nothing without the collection, without its columns or with only usable hashes", async () => {
    expect(passwordHashFindings(emptyDatabase())).toEqual([]);
    await store([{ id: "u1", username: "alice", passwordHash: THREE_PART }]);
    expect(passwordHashFindings(file)).toEqual([]);
    const other = join(dir, "other.db");
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE "authn_users" ("id" TEXT PRIMARY KEY, "email" TEXT)');
    db.close();
    expect(passwordHashFindings(other)).toEqual([]);
  });

  it("is part of the data command and sets its exit code to error", async () => {
    const root = tempDir(".tmp-password-hash-test-", join(PROJECT_ROOT, "__fixtures__"));
    projectRoots.push(root);
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
    await writeFile(
      join(root, "kestrel.config.ts"),
      'export default { modules: [{ use: "@michaelthielemann/kestrel-authn-multi", config: {} }], triggers: [] };\n',
    );
    await store([{ id: "u2", username: "bob", passwordHash: FURTHER_PARTS }]);
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter((f) => f.rule === "data/password-hash") ?? [];
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain("bob (u2)");
    expect(result.exitCode).toBe(1);
  });
});
