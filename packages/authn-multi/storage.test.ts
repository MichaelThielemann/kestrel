import { describe, expect, it } from "vitest";
import { guardStorage, runShapeMigrations } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createAuthnMulti, hashPassword, USERS } from "./impl.ts";
import { storage, USERNAME_KEY } from "./storage.ts";

const config = {
  identifier: "username" as const,
  minPasswordLength: 8,
  sessionTtlSeconds: 60,
  adminPermission: "users.manage",
};
const legacySchema = {
  username: { type: "string" as const, unique: true },
  passwordHash: "string" as const,
  roles: "json" as const,
  active: "boolean" as const,
  createdAt: "number" as const,
};

async function legacyUsers(names: string[]): Promise<Persistence> {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(USERS, legacySchema));
  for (const username of names)
    expectOk(
      await db.createOne(USERS, {
        username,
        passwordHash: hashPassword("long-enough"),
        roles: [],
        active: true,
        createdAt: 1,
      }),
    );
  return db;
}

async function keys(db: Persistence): Promise<Array<[string, unknown]>> {
  const rows = expectOk(
    await db.findMany<{ id: string; username: string; usernameKey?: string | null }>(
      USERS,
      {},
      { sort: { username: "asc" } },
    ),
  ).items;
  return rows.map((row) => [row.username, row.usernameKey ?? null]);
}

describe("the storage of authn/multi", () => {
  it("records a fresh database as current without a migration", async () => {
    const db = createFakePersistence();
    expect(expectOk(await guardStorage(storage(), { db, mode: "check" })).state).toBe("recorded");
    expect(expectOk(await guardStorage(storage(), { db, mode: "check" })).state).toBe("current");
  });

  it("refuses to start on accounts stored without the folded name in check mode and names the migration", async () => {
    const db = await legacyUsers(["Anna", "ben"]);
    const refused = expectErr(await guardStorage(storage(), { db, mode: "check" }), "STORAGE_REFUSED");
    expect(refused.message).toContain(USERNAME_KEY);
    expect(await keys(db)).toEqual([
      ["Anna", null],
      ["ben", null],
    ]);
  });

  it("fills in the folded name of every account in apply mode, after which a variant of a stored name is refused", async () => {
    const db = await legacyUsers(["Anna", " Ben", "Rene\u0301"]);
    expect(expectOk(await guardStorage(storage(), { db, mode: "apply" })).state).toBe("migrated");
    expect(await keys(db)).toEqual([
      [" Ben", "ben"],
      ["Anna", "anna"],
      ["Rene\u0301", "ren\u00e9"],
    ]);
    expect(expectOk(await guardStorage(storage(), { db, mode: "check" })).state).toBe("current");
    const authn = await createAuthnMulti(config, db);
    expect(
      expectErr(await authn.createUser({ username: "ANNA", password: "long-enough" }), "CONFLICT").details,
    ).toEqual({ field: "username", reason: "username" });
  });

  it("lists names that fold alike in its detection and plan, and refuses to apply while they are stored", async () => {
    const db = await legacyUsers(["max", "eve", "Max", "Eve "]);
    const planned = expectOk(await runShapeMigrations({ storages: [storage()], db, apply: false, blobWrites: false }));
    const migration = planned.modules[0]?.migrations[0];
    expect(migration?.detected).toMatchObject({ pending: 4 });
    expect(migration?.detected.sample).toHaveLength(4);
    expect(migration?.plan?.counts).toEqual({ accounts: 4, clashes: 2 });
    expect(migration?.plan?.notes.map((note) => note.reason).join("\n")).toMatch(
      /"Eve " \(.+\) and "eve" \(.+\)[\s\S]*"Max" \(.+\) and "max" \(.+\)/,
    );
    const failed = expectErr(await guardStorage(storage(), { db, mode: "apply" }), "STORAGE_MIGRATION_FAILED");
    expect(failed.message).toContain("differ only by letter case");
    expect(failed.message).toContain("data/username-fold");
    expect(await keys(db)).toEqual([
      ["Eve ", null],
      ["Max", null],
      ["eve", null],
      ["max", null],
    ]);
  });
});
