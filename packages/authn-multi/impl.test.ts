import { describe, it, expect } from "vitest";
import { authnContractTests } from "@michaelthielemann/kestrel-contracts/authn.contract.test";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { Authz } from "@michaelthielemann/kestrel-contracts/authz";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { ok, type Result } from "@michaelthielemann/kestrel/result";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { createAuthnMulti, hashPassword, tokenFromHeaders, RECOVERIES, SESSIONS, USERS } from "./impl.ts";
import module from "./module.ts";

const config = {
  identifier: "username" as const,
  minPasswordLength: 8,
  sessionTtlSeconds: 60,
  adminPermission: "users.manage",
};

const adminAuthz: Authz = {
  async can(identity, permission) {
    const roles = identity.claims.roles;
    return ok(permission === "users.manage" && Array.isArray(roles) && roles.includes("admin"));
  },
};

authnContractTests(async () => {
  const authn = await createAuthnMulti(config, createFakePersistence());
  expectOk(await authn.createUser({ username: "alice", password: "secret-123", roles: ["editor"] }));
  return { authn, validCredentials: { username: "alice", password: "secret-123" } };
});

describe("authn/multi", () => {
  it("bootstraps the first user only when the collection is empty", async () => {
    const db = createFakePersistence();
    const bootstrap = { username: "admin", passwordHash: hashPassword("bootstrap-pw"), roles: ["admin"] };
    const a = await createAuthnMulti({ ...config, bootstrap }, db);
    expect(expectOk(await a.listUsers()).map((u) => u.username)).toEqual(["admin"]);
    const session = expectOk(await a.login({ username: "admin", password: "bootstrap-pw" }));
    expect(session?.identity.claims).toEqual({ username: "admin", roles: ["admin"] });
    await createAuthnMulti({ ...config, bootstrap: { ...bootstrap, username: "again" } }, db);
    expect(expectOk(await db.count(USERS, {}))).toBe(1);
  });

  it("enforces unique usernames and password length", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    expectErr(await a.createUser({ username: "bob", password: "long-enough" }), "CONFLICT");
    expectErr(await a.createUser({ username: "eve", password: "short" }), "VALIDATION");
    const race = await Promise.all([
      a.createUser({ username: "race", password: "long-enough" }),
      a.createUser({ username: "race", password: "long-enough" }),
    ]);
    expect(race.filter((r) => r.ok)).toHaveLength(1);
    const lost = race.find((r) => !r.ok);
    expect(lost && !lost.ok ? lost.error : null).toMatchObject({
      code: "CONFLICT",
      message: 'authn/multi: user "race" already exists',
    });
  });

  it("never exposes password hashes", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    expect(user).not.toHaveProperty("passwordHash");
    expect(expectOk(await a.listUsers())[0]).not.toHaveProperty("passwordHash");
  });

  it("setPassword invalidates sessions, changePassword needs the current one", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await a.setPassword(user.id, "another-one"));
    expect(expectOk(await a.resolve(session?.token ?? ""))).toBeNull();
    expectErr(await a.changePassword(user.id, "wrong", "third-pass"), "VALIDATION");
    expectOk(await a.changePassword(user.id, "another-one", "third-pass"));
    expect(expectOk(await a.login({ username: "bob", password: "third-pass" }))).not.toBeNull();
  });

  it("changePassword ends every other session but keeps the current one", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const mine = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    const other = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await a.changePassword(user.id, "long-enough", "another-one", mine?.token));
    expect(expectOk(await a.resolve(mine?.token ?? ""))).not.toBeNull();
    expect(expectOk(await a.resolve(other?.token ?? ""))).toBeNull();
    expectOk(await a.changePassword(user.id, "another-one", "third-pass"));
    expect(expectOk(await a.resolve(mine?.token ?? ""))).toBeNull();
  });

  it("deactivated users cannot log in and lose their sessions", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await a.setActive(user.id, false));
    expect(expectOk(await a.resolve(session?.token ?? ""))).toBeNull();
    expect(expectOk(await a.login({ username: "bob", password: "long-enough" }))).toBeNull();
    expectOk(await a.setActive(user.id, true));
    expect(expectOk(await a.login({ username: "bob", password: "long-enough" }))).not.toBeNull();
  });

  it("sessions expire and cleanup removes them", async () => {
    let t = 1_000_000;
    const db = createFakePersistence();
    const a = await createAuthnMulti(config, db, () => t);
    expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    t += 61_000;
    expect(expectOk(await a.cleanupSessions())).toBe(1);
    expect(expectOk(await db.count(SESSIONS, {}))).toBe(0);
    expect(expectOk(await a.resolve(session?.token ?? ""))).toBeNull();
  });

  it("stores only a digest of the session token, never the token itself", async () => {
    const db = createFakePersistence();
    const a = await createAuthnMulti(config, db);
    expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    const token = session?.token ?? "";
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = expectOk(await db.findMany<Record<string, unknown> & { id: string }>(SESSIONS, {})).items;
    expect(rows).toHaveLength(1);
    for (const row of rows) for (const value of Object.values(row)) expect(JSON.stringify(value)).not.toContain(token);
    expect(expectOk(await a.resolve(token))?.claims).toMatchObject({ username: "bob" });
    expect(expectOk(await a.resolve(rows[0]?.id ?? ""))).toBeNull();
  });

  it("logout, changePassword and cleanup work on the stored digest", async () => {
    let t = 1_000_000;
    const db = createFakePersistence();
    const a = await createAuthnMulti(config, db, () => t);
    const user = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const first = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await a.logout(first?.token ?? ""));
    expect(expectOk(await db.count(SESSIONS, {}))).toBe(0);
    const kept = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await a.changePassword(user.id, "long-enough", "another-one", kept?.token));
    expect(expectOk(await db.count(SESSIONS, {}))).toBe(1);
    expect(expectOk(await a.resolve(kept?.token ?? ""))).not.toBeNull();
    t += 61_000;
    expect(expectOk(await a.cleanupSessions())).toBe(1);
  });

  it("drops sessions stored in the earlier plain-token format at setup, so their tokens stop working", async () => {
    const db = createFakePersistence();
    const before = await createAuthnMulti(config, db);
    const user = expectOk(await before.createUser({ username: "bob", password: "long-enough" }));
    const legacyToken = "2f1c6a7e-0b3d-4c1e-9a55-7d0e4b2c9f10";
    expectOk(await db.createOne(SESSIONS, { id: legacyToken, userId: user.id, expiresAt: Date.now() + 60_000 }));
    const after = await createAuthnMulti(config, db);
    expect(expectOk(await db.count(SESSIONS, {}))).toBe(0);
    expect(expectOk(await after.resolve(legacyToken))).toBeNull();
  });

  it("reads the token from the bearer header case-insensitively, or from the cookie", () => {
    expect(tokenFromHeaders({ authorization: "Bearer abc" })).toBe("abc");
    expect(tokenFromHeaders({ authorization: "bearer abc" })).toBe("abc");
    expect(tokenFromHeaders({ authorization: "BEARER abc" })).toBe("abc");
    expect(tokenFromHeaders({ cookie: "x=1; __Host-kestrel_token=abc%20d" })).toBe("abc d");
    expect(tokenFromHeaders({ cookie: "kestrel_token=abc" })).toBeUndefined();
    expect(tokenFromHeaders({})).toBeUndefined();
  });

  it("uses email as identifier when configured", async () => {
    const a = await createAuthnMulti({ ...config, identifier: "email" }, createFakePersistence());
    expectOk(await a.createUser({ username: "bob@example.org", password: "long-enough" }));
    expect(expectOk(await a.login({ email: "bob@example.org", password: "long-enough" }))).not.toBeNull();
    expect(expectOk(await a.login({ username: "bob@example.org", password: "long-enough" }))).toBeNull();
  });
});

describe("authn/multi login names", () => {
  const nfd = "Ame\u0301lie@example.org";
  const nfc = "Am\u00e9lie@example.org";

  async function withRows(rows: { username: string; password: string }[]) {
    const db = createFakePersistence();
    const a = await createAuthnMulti({ ...config, identifier: "email" }, db);
    const ids: Record<string, string> = {};
    for (const row of rows) {
      const created = expectOk(
        await db.createOne(USERS, {
          username: row.username,
          passwordHash: hashPassword(row.password),
          roles: [],
          active: true,
          createdAt: 0,
        }),
      );
      ids[row.username] = created.id;
    }
    const who = async (email: string, password: string) =>
      expectOk(await a.login({ email, password }))?.identity.id ?? null;
    return { a, db, ids, who };
  }

  it("signs in with another letter case, another Unicode form or surrounding spaces", async () => {
    const a = await createAuthnMulti({ ...config, identifier: "email" }, createFakePersistence());
    const anna = expectOk(await a.createUser({ username: "Anna.Schmidt@example.org", password: "long-enough" }));
    const amelie = expectOk(await a.createUser({ username: nfc, password: "long-enough" }));
    for (const email of ["anna.schmidt@example.org", "ANNA.SCHMIDT@EXAMPLE.ORG", " Anna.Schmidt@example.org "]) {
      expect(expectOk(await a.login({ email, password: "long-enough" }))?.identity.id, email).toBe(anna.id);
      expect(expectOk(await a.login({ email, password: "wrong-password" })), email).toBeNull();
    }
    expect(expectOk(await a.login({ email: nfd, password: "long-enough" }))?.identity.id).toBe(amelie.id);
    expect(expectOk(await a.login({ email: "anna.schmidt@example.com", password: "long-enough" }))).toBeNull();
  });

  it("stores names trimmed and in NFC when creating, renaming and bootstrapping", async () => {
    const db = createFakePersistence();
    const bootstrap = { username: ` ${nfd} `, passwordHash: hashPassword("bootstrap-pw"), roles: ["admin"] };
    const a = await createAuthnMulti({ ...config, bootstrap }, db);
    const bob = expectOk(await a.createUser({ username: "  Bob ", password: "long-enough" }));
    expect(bob.username).toBe("Bob");
    expectErr(await a.createUser({ username: "Bob ", password: "long-enough" }), "CONFLICT");
    expect(expectOk(await a.updateUser(bob.id, { username: ` ${nfd}x ` })).username).toBe(`${nfc}x`);
    expect(expectOk(await a.listUsers()).map((u) => u.username)).toEqual([nfc, `${nfc}x`]);
  });

  it("treats a rename that differs only by surrounding spaces or Unicode form as no change", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await a.createUser({ username: nfc, password: "long-enough" }));
    expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const before = expectOk(await a.getUser(user.id));
    expect(expectOk(await a.updateUser(user.id, { username: ` ${nfd} ` }))).toEqual(before);
    expectErr(await a.updateUser(user.id, { username: " bob " }), "CONFLICT");
  });

  it("renames an account stored with surrounding spaces to its trimmed name, and refuses it while another account holds that name", async () => {
    const { a, ids, who } = await withRows([
      { username: " tom ", password: "long-enough" },
      { username: " ida ", password: "long-enough" },
      { username: "ida", password: "long-enough" },
    ]);
    expect(expectOk(await a.updateUser(ids[" tom "] ?? "", { username: " tom " })).username).toBe("tom");
    expect(await who("tom", "long-enough")).toBe(ids[" tom "]);
    expectErr(await a.updateUser(ids[" ida "] ?? "", { username: "ida" }), "CONFLICT");
  });

  it("keeps every stored name usable when two accounts differ only by letter case, and refuses a third spelling", async () => {
    const { ids, who } = await withRows([
      { username: "max@example.org", password: "lower-password" },
      { username: "Max@example.org", password: "upper-password" },
    ]);
    expect(await who("max@example.org", "lower-password")).toBe(ids["max@example.org"]);
    expect(await who("Max@example.org", "upper-password")).toBe(ids["Max@example.org"]);
    expect(await who("MAX@example.org", "lower-password")).toBeNull();
    expect(await who("MAX@example.org", "upper-password")).toBeNull();
  });

  it("refuses to create a user whose name differs from another account's only by letter case, Unicode form or spaces", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    expectOk(await a.createUser({ username: "max@example.org", password: "long-enough" }));
    expectOk(await a.createUser({ username: nfc, password: "long-enough" }));
    for (const username of ["Max@example.org", "MAX@EXAMPLE.ORG", " max@example.org ", nfd, nfc.toUpperCase()]) {
      expect(
        expectErr(await a.createUser({ username, password: "long-enough" }), "CONFLICT").message,
        username,
      ).toContain("already exists");
    }
    expect(expectOk(await a.listUsers())).toHaveLength(2);
  });

  it("names the account that holds the name when only the letter case differs", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    expectOk(await a.createUser({ username: "max", password: "long-enough" }));
    expect(expectErr(await a.createUser({ username: "Max", password: "long-enough" }), "CONFLICT").message).toContain(
      'already exists as "max"',
    );
    expect(expectErr(await a.createUser({ username: "max", password: "long-enough" }), "CONFLICT").message).toBe(
      'authn/multi: user "max" already exists',
    );
  });

  it("refuses to rename a user to a variant of another account's name but lets it change its own letter case", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const max = expectOk(await a.createUser({ username: "max", password: "long-enough" }));
    const eve = expectOk(await a.createUser({ username: "eve", password: "long-enough" }));
    expectErr(await a.updateUser(eve.id, { username: "Max" }), "CONFLICT");
    expectErr(await a.updateUser(eve.id, { username: " MAX " }), "CONFLICT");
    expect(expectOk(await a.getUser(eve.id))?.username).toBe("eve");
    expect(expectOk(await a.updateUser(max.id, { username: "Max" })).username).toBe("Max");
    expect(expectOk(await a.updateUser(max.id, { username: "MAX" })).username).toBe("MAX");
    expectErr(await a.createUser({ username: "max", password: "long-enough" }), "CONFLICT");
  });

  it("keeps signing in two accounts that already differ only by letter case, and refuses a rename into a variant of either name", async () => {
    const { a, ids, who } = await withRows([
      { username: "max@example.org", password: "lower-password" },
      { username: "Max@example.org", password: "upper-password" },
      { username: "tom@example.org", password: "tom-password" },
    ]);
    expectErr(await a.updateUser(ids["tom@example.org"] ?? "", { username: "MAX@example.org" }), "CONFLICT");
    expectErr(await a.updateUser(ids["Max@example.org"] ?? "", { username: "MAX@example.org" }), "CONFLICT");
    expect(
      expectOk(await a.updateUser(ids["Max@example.org"] ?? "", { username: "Maxine@example.org" })).username,
    ).toBe("Maxine@example.org");
    expect(await who("max@example.org", "lower-password")).toBe(ids["max@example.org"]);
    expect(await who("Maxine@example.org", "upper-password")).toBe(ids["Max@example.org"]);
  });

  it("prefers the exact stored name over its trimmed form when an account with surrounding spaces exists", async () => {
    const { ids, who } = await withRows([
      { username: " lea@example.org", password: "spaced-password" },
      { username: "lea@example.org", password: "plain-password" },
    ]);
    expect(await who(" lea@example.org", "spaced-password")).toBe(ids[" lea@example.org"]);
    expect(await who("lea@example.org", "plain-password")).toBe(ids["lea@example.org"]);
    expect(await who("lea@example.org ", "plain-password")).toBe(ids["lea@example.org"]);
    expect(await who("Lea@example.org", "plain-password")).toBeNull();
  });

  it("signs in to an account stored in another Unicode form or with surrounding spaces", async () => {
    const { ids, who } = await withRows([
      { username: nfd, password: "long-enough" },
      { username: " tom@example.org ", password: "long-enough" },
    ]);
    expect(await who(nfc, "long-enough")).toBe(ids[nfd]);
    expect(await who("Tom@example.org", "long-enough")).toBe(ids[" tom@example.org "]);
  });
});

describe("authn/multi user administration", () => {
  it("renames a user and keeps their sessions, but refuses a name another user holds", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const bob = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    expectOk(await a.createUser({ username: "eve", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expect(expectOk(await a.updateUser(bob.id, { username: "bobby" }))).toMatchObject({
      id: bob.id,
      username: "bobby",
      roles: [],
    });
    expect(expectOk(await a.resolve(session?.token ?? ""))?.claims).toEqual({ username: "bobby", roles: [] });
    expectErr(await a.updateUser(bob.id, { username: "eve" }), "CONFLICT");
    expectErr(await a.updateUser(bob.id, { username: " " }), "VALIDATION");
    expectErr(await a.updateUser("nope", { username: "x" }), "NOT_FOUND");
  });

  it("sets roles, rejects an empty one and ends the sessions of that user only", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const bob = expectOk(await a.createUser({ username: "bob", password: "long-enough", roles: ["editor"] }));
    expectOk(await a.createUser({ username: "eve", password: "long-enough" }));
    const bobs = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    const eves = expectOk(await a.login({ username: "eve", password: "long-enough" }));
    expectErr(await a.updateUser(bob.id, { roles: ["editor", " "] }), "VALIDATION");
    expect(expectOk(await a.updateUser(bob.id, { roles: [] })).roles).toEqual([]);
    expect(expectOk(await a.resolve(bobs?.token ?? ""))).toBeNull();
    expect(expectOk(await a.resolve(eves?.token ?? ""))).not.toBeNull();
  });

  it("deletes a user with their sessions", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const bob = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await a.deleteUser(bob.id));
    expect(expectOk(await a.getUser(bob.id))).toBeNull();
    expect(expectOk(await a.resolve(session?.token ?? ""))).toBeNull();
    expectErr(await a.deleteUser(bob.id), "NOT_FOUND");
  });

  it("never lets the last active admin lose the permission, be deactivated or be deleted", async () => {
    const a = await createAuthnMulti(config, createFakePersistence(), Date.now, adminAuthz);
    const admin = expectOk(await a.createUser({ username: "admin", password: "long-enough", roles: ["admin"] }));
    expectOk(await a.createUser({ username: "bob", password: "long-enough", roles: ["editor"] }));
    expectErr(await a.updateUser(admin.id, { roles: ["editor"] }), "LAST_ADMIN");
    expectErr(await a.setActive(admin.id, false), "LAST_ADMIN");
    expectErr(await a.deleteUser(admin.id), "LAST_ADMIN");
    expectOk(await a.updateUser(admin.id, { username: "boss" }));

    const second = expectOk(await a.createUser({ username: "second", password: "long-enough", roles: ["admin"] }));
    expectOk(await a.updateUser(admin.id, { roles: ["editor"] }));
    expectErr(await a.deleteUser(second.id), "LAST_ADMIN");
    expectOk(await a.updateUser(admin.id, { roles: ["admin"] }));
    expectOk(await a.setActive(second.id, false));
  });

  it("counts only active users as admins", async () => {
    const a = await createAuthnMulti(config, createFakePersistence(), Date.now, adminAuthz);
    const admin = expectOk(await a.createUser({ username: "admin", password: "long-enough", roles: ["admin"] }));
    const spare = expectOk(await a.createUser({ username: "spare", password: "long-enough", roles: ["admin"] }));
    expectOk(await a.setActive(spare.id, false));
    expectErr(await a.deleteUser(admin.id), "LAST_ADMIN");
  });

  it("guards nothing without an authz module, because nobody can be known to be an admin", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const admin = expectOk(await a.createUser({ username: "admin", password: "long-enough", roles: ["admin"] }));
    expectOk(await a.deleteUser(admin.id));
  });
});

function recordingLogger(): Logger & {
  warnings: Array<{ message: string; data?: Record<string, unknown> }>;
  infos: string[];
} {
  const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
  const infos: string[] = [];
  return {
    warnings,
    infos,
    step() {},
    info(message) {
      infos.push(message);
    },
    warn(message, data) {
      warnings.push(data === undefined ? { message } : { message, data });
    },
    error() {},
  };
}

describe("authn/multi single admin warning", () => {
  async function seeded(roles: string[][], activeFlags: boolean[] = []) {
    const db = createFakePersistence();
    const seed = await createAuthnMulti(config, db, Date.now, adminAuthz);
    for (const [i, userRoles] of roles.entries()) {
      const user = expectOk(await seed.createUser({ username: `user${i}`, password: "long-enough", roles: userRoles }));
      if (activeFlags[i] === false) expectOk(await seed.setActive(user.id, false));
    }
    return db;
  }

  it("warns once at boot when exactly one active account holds the admin permission", async () => {
    const db = await seeded([["admin"], ["editor"]]);
    const logger = recordingLogger();
    await createAuthnMulti(config, db, Date.now, adminAuthz, logger);
    expect(logger.warnings).toHaveLength(1);
    expect(logger.warnings[0]?.message).toContain("only one active account holds");
    expect(logger.warnings[0]?.message).toContain("users.manage");
    expect(logger.warnings[0]?.data).toBeUndefined();
    expect(logger.infos).toEqual([]);
  });

  it("warns for the bootstrap account of a fresh install", async () => {
    const logger = recordingLogger();
    const bootstrap = { username: "admin", passwordHash: hashPassword("bootstrap-pw"), roles: ["admin"] };
    await createAuthnMulti({ ...config, bootstrap }, createFakePersistence(), Date.now, adminAuthz, logger);
    expect(logger.warnings).toHaveLength(1);
  });

  it("stays quiet with two active admin accounts", async () => {
    const db = await seeded([["admin"], ["admin"]]);
    const logger = recordingLogger();
    await createAuthnMulti(config, db, Date.now, adminAuthz, logger);
    expect(logger.warnings).toEqual([]);
  });

  it("counts only active accounts", async () => {
    const db = await seeded([["admin"], ["admin"]], [true, false]);
    const logger = recordingLogger();
    await createAuthnMulti(config, db, Date.now, adminAuthz, logger);
    expect(logger.warnings).toHaveLength(1);
  });

  it("stays quiet when nobody holds the permission", async () => {
    const db = await seeded([["editor"]]);
    const logger = recordingLogger();
    await createAuthnMulti(config, db, Date.now, adminAuthz, logger);
    expect(logger.warnings).toEqual([]);
  });

  it("names the configured admin permission", async () => {
    const db = await seeded([["admin"]]);
    const logger = recordingLogger();
    const custom: Authz = {
      can: async (identity, permission) =>
        ok(
          permission === "site.owner" &&
            Array.isArray(identity.claims.roles) &&
            identity.claims.roles.includes("admin"),
        ),
    };
    await createAuthnMulti({ ...config, adminPermission: "site.owner" }, db, Date.now, custom, logger);
    expect(logger.warnings[0]?.message).toContain("site.owner");
  });

  it("stays quiet without an authz module", async () => {
    const db = await seeded([["admin"]]);
    const logger = recordingLogger();
    await createAuthnMulti(config, db, Date.now, undefined, logger);
    expect(logger.warnings).toEqual([]);
  });

  it("boots without a logger", async () => {
    const db = await seeded([["admin"]]);
    expect(await createAuthnMulti(config, db, Date.now, adminAuthz)).toBeDefined();
  });

  it("falls back to info for a logger without warn", async () => {
    const db = await seeded([["admin"]]);
    const infos: string[] = [];
    await createAuthnMulti(config, db, Date.now, adminAuthz, {
      step() {},
      info: (message) => void infos.push(message),
      error() {},
    });
    expect(infos).toHaveLength(1);
  });
});

describe("authn/multi recovery at boot", () => {
  async function seededOwner() {
    const db = createFakePersistence();
    const seed = await createAuthnMulti(config, db);
    const owner = expectOk(
      await seed.createUser({ username: "owner", password: "the old password", roles: ["admin"] }),
    );
    const session = expectOk(await seed.login({ username: "owner", password: "the old password" }));
    return { db, owner, token: session?.token ?? "" };
  }

  const messages = (logger: ReturnType<typeof recordingLogger>) => logger.warnings.map((warning) => warning.message);

  it("sets the hash of the named account, ends its sessions, keeps its roles and logs the change", async () => {
    const { db, owner, token } = await seededOwner();
    const logger = recordingLogger();
    const a = await createAuthnMulti(
      { ...config, recovery: { username: "owner", passwordHash: hashPassword("the new password") } },
      db,
      Date.now,
      undefined,
      logger,
    );
    expect(expectOk(await a.resolve(token))).toBeNull();
    expect(expectOk(await a.login({ username: "owner", password: "the old password" }))).toBeNull();
    const session = expectOk(await a.login({ username: "owner", password: "the new password" }));
    expect(session?.identity).toEqual({ id: owner.id, claims: { username: "owner", roles: ["admin"] } });
    expect(expectOk(await a.listUsers())).toEqual([owner]);
    expect(messages(logger)).toEqual([
      'authn/multi: recovery set a new password for account "owner" and ended its sessions',
    ]);
    expect(logger.warnings[0]?.data).toEqual({ userId: owner.id });
    expect(JSON.stringify(logger.warnings)).not.toContain("scrypt$");
  });

  it("a restart with the same value ends no session again and keeps a password set since", async () => {
    const { db, owner } = await seededOwner();
    const recovery = { username: "owner", passwordHash: hashPassword("the new password") };
    await createAuthnMulti({ ...config, recovery }, db);
    const a = await createAuthnMulti({ ...config, recovery }, db);
    const session = expectOk(await a.login({ username: "owner", password: "the new password" }));
    expectOk(await a.changePassword(owner.id, "the new password", "chosen after signing in", session?.token));

    const logger = recordingLogger();
    const restarted = await createAuthnMulti({ ...config, recovery }, db, Date.now, undefined, logger);
    expect(expectOk(await restarted.resolve(session?.token ?? ""))).not.toBeNull();
    expect(expectOk(await restarted.login({ username: "owner", password: "chosen after signing in" }))).not.toBeNull();
    expect(expectOk(await restarted.login({ username: "owner", password: "the new password" }))).toBeNull();
    expect(messages(logger)).toEqual([]);
    expect(logger.infos).toHaveLength(1);
    expect(logger.infos[0]).toMatch(
      /^authn\/multi: recovery for account "owner" was applied at \d{4}-\d\d-\d\dT.*; it applies again only with another passwordHash$/,
    );
    expect(expectOk(await db.count(RECOVERIES, {}))).toBe(1);
  });

  it("applies again with another hash", async () => {
    const { db } = await seededOwner();
    await createAuthnMulti(
      { ...config, recovery: { username: "owner", passwordHash: hashPassword("the new password") } },
      db,
    );
    const a = await createAuthnMulti(
      { ...config, recovery: { username: "owner", passwordHash: hashPassword("a third password") } },
      db,
    );
    expect(expectOk(await a.login({ username: "owner", password: "a third password" }))).not.toBeNull();
    expect(expectOk(await db.count(RECOVERIES, {}))).toBe(2);
  });

  it("keeps no hash in its own collection", async () => {
    const { db } = await seededOwner();
    const passwordHash = hashPassword("the new password");
    await createAuthnMulti({ ...config, recovery: { username: "owner", passwordHash } }, db);
    const rows = expectOk(await db.findMany(RECOVERIES, {})).items;
    expect(rows).toHaveLength(1);
    for (const part of passwordHash.split("$").slice(-2)) expect(JSON.stringify(rows)).not.toContain(part);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(["announced", "appliedAt", "eventId", "id", "userId"]);
  });

  it("creates no account for a name nobody has, and applies once the account exists", async () => {
    const db = createFakePersistence();
    const logger = recordingLogger();
    const recovery = { username: "nobody", passwordHash: hashPassword("the new password") };
    const a = await createAuthnMulti({ ...config, recovery }, db, Date.now, undefined, logger);
    expect(expectOk(await a.listUsers())).toEqual([]);
    expect(messages(logger)[0]).toBe(
      'authn/multi: recovery names no account "nobody" (names match as stored, letter case included); recovery creates no account, so nothing was changed',
    );
    expect(expectOk(await db.count(RECOVERIES, {}))).toBe(0);

    expectOk(await a.createUser({ username: "nobody", password: "chosen by someone" }));
    const restarted = await createAuthnMulti({ ...config, recovery }, db);
    expect(expectOk(await restarted.login({ username: "nobody", password: "the new password" }))).not.toBeNull();
  });

  it("matches the name as stored, after trimming and NFC", async () => {
    const { db } = await seededOwner();
    const passwordHash = hashPassword("the new password");
    const other = await createAuthnMulti({ ...config, recovery: { username: "Owner", passwordHash } }, db);
    expect(expectOk(await other.login({ username: "owner", password: "the new password" }))).toBeNull();
    const trimmed = await createAuthnMulti({ ...config, recovery: { username: " owner ", passwordHash } }, db);
    expect(expectOk(await trimmed.login({ username: "owner", password: "the new password" }))).not.toBeNull();
  });

  it("finds the account of a name with a control character, stored without it or, by an earlier release, with it", async () => {
    const written = "ow\u0007ner";
    const recovery = { username: written, passwordHash: hashPassword("the new password") };
    const { db, owner } = await seededOwner();
    expect(
      expectOk(
        await (
          await createAuthnMulti({ ...config, recovery }, db)
        ).login({ username: "owner", password: "the new password" }),
      ),
    ).not.toBeNull();
    const earlier = await seededOwner();
    expectOk(await earlier.db.updateOne("authn_users", earlier.owner.id, { username: written, usernameKey: written }));
    expectOk(
      await (
        await createAuthnMulti(config, earlier.db)
      ).createUser({ username: "owner", password: "the old password" }),
    );
    const recovered = await createAuthnMulti({ ...config, recovery }, earlier.db);
    expect(expectOk(await recovered.login({ username: written, password: "the new password" }))).not.toBeNull();
    expect(expectOk(await recovered.login({ username: "owner", password: "the new password" }))).toBeNull();
    expect(owner.username).toBe("owner");
  });

  it("leaves a deactivated account deactivated and says so", async () => {
    const { db, owner } = await seededOwner();
    const seed = await createAuthnMulti(config, db);
    expectOk(await seed.setActive(owner.id, false));
    const logger = recordingLogger();
    const a = await createAuthnMulti(
      { ...config, recovery: { username: "owner", passwordHash: hashPassword("the new password") } },
      db,
      Date.now,
      undefined,
      logger,
    );
    expect(expectOk(await a.getUser(owner.id))?.active).toBe(false);
    expect(messages(logger)[1]).toBe('authn/multi: account "owner" is deactivated; recovery does not activate it');
  });

  it("checks the hash like bootstrap: a malformed one stops the start, one that checks no password changes nothing", async () => {
    const { db, token } = await seededOwner();
    await expect(
      createAuthnMulti({ ...config, recovery: { username: "owner", passwordHash: "plain text" } }, db),
    ).rejects.toThrow(/^authn\/multi: passwordHash must look like .*recovery: not a scrypt hash$/);
    const logger = recordingLogger();
    const a = await createAuthnMulti(
      { ...config, recovery: { username: "owner", passwordHash: "scrypt$zz$zz" } },
      db,
      Date.now,
      undefined,
      logger,
    );
    expect(messages(logger)[0]).toMatch(
      /^authn\/multi: recovery.passwordHash checks no password \(.*\); nothing was changed; set it again with hashPassword\(\)$/,
    );
    expect(expectOk(await a.resolve(token))).not.toBeNull();
    expect(expectOk(await a.login({ username: "owner", password: "the old password" }))).not.toBeNull();
    expect(expectOk(await db.count(RECOVERIES, {}))).toBe(0);
  });

  it("logs nothing about recovery without the option", async () => {
    const { db } = await seededOwner();
    const logger = recordingLogger();
    await createAuthnMulti(config, db, Date.now, undefined, logger);
    expect(logger.warnings).toEqual([]);
    expect(logger.infos).toEqual([]);
  });
});

const ctx = (
  overrides: {
    payload?: Record<string, unknown>;
    params?: Record<string, string>;
    headers?: Record<string, string>;
  } = {},
) =>
  createContext({
    trigger: { kind: "http", name: "t" },
    payload: overrides.payload ?? {},
    params: overrides.params ?? {},
    headers: overrides.headers ?? {},
  });

describe("authn/multi module steps", () => {
  it("login: UNAUTHENTICATED on wrong credentials, ok on right ones", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const login = module.steps!(authn).login;
    expect(
      expectErr(await login(ctx({ payload: { username: "bob", password: "wrong" } })), "UNAUTHENTICATED").details,
    ).toEqual({ username: "bob" });
    const step = expectOk(await login(ctx({ payload: { username: "bob", password: "long-enough" } })));
    expect(typeof step.token).toBe("string");
    expect(step.identity).toMatchObject({ claims: { username: "bob" } });
  });

  it("requireUser: UNAUTHENTICATED without a valid token, ok with one", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const login = module.steps!(authn).login;
    const requireUser = module.steps!(authn).requireUser;
    expectErr(await requireUser(ctx()), "UNAUTHENTICATED");
    expectErr(await requireUser(ctx({ headers: { authorization: "Bearer nope" } })), "UNAUTHENTICATED");
    const session = expectOk(await login(ctx({ payload: { username: "bob", password: "long-enough" } })));
    const step = expectOk(await requireUser(ctx({ headers: { authorization: `Bearer ${session.token}` } })));
    expect(step.identity).toMatchObject({ claims: { username: "bob" } });
  });

  it("createUser: CONFLICT on a duplicate username, ok otherwise", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const createUser = module.steps!(authn).createUser;
    expectOk(await createUser(ctx({ payload: { username: "bob", password: "long-enough" } })));
    expectErr(await createUser(ctx({ payload: { username: "bob", password: "long-enough" } })), "CONFLICT");
  });

  it("getUser: NOT_FOUND for an unknown id, ok for a known one", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const getUser = module.steps!(authn).getUser;
    expectErr(await getUser(ctx({ params: { id: "nope" } })), "NOT_FOUND");
    expectOk(await getUser(ctx({ params: { id: user.id } })));
  });

  it("deactivateUser: VALIDATION for self, NOT_FOUND for an unknown id, ok otherwise", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const deactivateUser = module.steps!(authn).deactivateUser;
    const asSelf = { ...ctx({ params: { id: user.id } }), identity: { id: user.id, claims: {} } };
    expectErr(await deactivateUser(asSelf), "VALIDATION");
    expectErr(await deactivateUser(ctx({ params: { id: "nope" } })), "NOT_FOUND");
    expectOk(await deactivateUser(ctx({ params: { id: user.id } })));
  });

  it("updateUser: VALIDATION without a field, CONFLICT on a taken name, ok otherwise", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    expectOk(await authn.createUser({ username: "eve", password: "long-enough" }));
    const updateUser = module.steps!(authn).updateUser;
    expectErr(await updateUser(ctx({ params: { id: user.id } })), "VALIDATION");
    expectErr(await updateUser(ctx({ params: { id: user.id }, payload: { username: "eve" } })), "CONFLICT");
    const step = expectOk(
      await updateUser(ctx({ params: { id: user.id }, payload: { username: "bobby", roles: ["editor"] } })),
    );
    expect(step.result).toMatchObject({ username: "bobby", roles: ["editor"] });
  });

  it("deleteUser: VALIDATION for self, NOT_FOUND for an unknown id, ok otherwise", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const deleteUser = module.steps!(authn).deleteUser;
    const asSelf = { ...ctx({ params: { id: user.id } }), identity: { id: user.id, claims: {} } };
    expectErr(await deleteUser(asSelf), "VALIDATION");
    expectErr(await deleteUser(ctx({ params: { id: "nope" } })), "NOT_FOUND");
    const step = expectOk(await deleteUser(ctx({ params: { id: user.id } })));
    expect(step.result).toMatchObject({ ok: true });
  });

  it("activateUser: NOT_FOUND for an unknown id, ok for a known one", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const activateUser = module.steps!(authn).activateUser;
    expectErr(await activateUser(ctx({ params: { id: "nope" } })), "NOT_FOUND");
    expectOk(await activateUser(ctx({ params: { id: user.id } })));
  });

  it("changePassword: UNAUTHENTICATED without identity, VALIDATION on missing fields", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const changePassword = module.steps!(authn).changePassword;
    expectErr(
      await changePassword(ctx({ payload: { currentPassword: "long-enough", newPassword: "another-one" } })),
      "UNAUTHENTICATED",
    );
    const withIdentity = { ...ctx({ payload: {} }), identity: { id: user.id, claims: {} } };
    expectErr(await changePassword(withIdentity), "VALIDATION");
  });

  describe("setPassword step", () => {
    it("NOT_FOUND for an unknown user, VALIDATION for a short password, ok for a valid one", async () => {
      const authn = await createAuthnMulti(config, createFakePersistence());
      const user = expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
      const setPassword = module.steps!(authn).setPassword;
      const payload = (id: string, password: string) => ctx({ params: { id }, payload: { password } });
      expectErr(await setPassword(payload("nope", "long-enough-2")), "NOT_FOUND");
      expectErr(await setPassword(payload(user.id, "short")), "VALIDATION");
      const step = expectOk(await setPassword(payload(user.id, "long-enough-2")));
      expect(step.result).toMatchObject({ ok: true });
    });
  });

  it("every contract-backed step propagates a transient persistence failure as a retryable 503", async () => {
    const db = createFakePersistence();
    const authn = await createAuthnMulti(config, db);
    const steps = module.steps!(authn);
    const calls: Array<() => Promise<Result<Context, KestrelError>>> = [
      () => steps.login(ctx({ payload: { username: "bob", password: "long-enough" } })),
      () => steps.identifyUser(ctx({ headers: { authorization: "Bearer sometoken" } })),
      () => steps.requireUser(ctx({ headers: { authorization: "Bearer sometoken" } })),
      () => steps.logout({ ...ctx(), token: "sometoken" }),
      () => steps.createUser(ctx({ payload: { username: "carol", password: "long-enough" } })),
      () => steps.listUsers(ctx()),
      () => steps.getUser(ctx({ params: { id: "someid" } })),
      () => steps.setPassword(ctx({ params: { id: "someid" }, payload: { password: "long-enough" } })),
      () =>
        steps.changePassword({
          ...ctx({ payload: { currentPassword: "a", newPassword: "long-enough" } }),
          identity: { id: "someid", claims: {} },
        }),
      () => steps.deactivateUser(ctx({ params: { id: "someid" } })),
      () => steps.activateUser(ctx({ params: { id: "someid" } })),
      () => steps.cleanupSessions(ctx()),
    ];

    for (const call of calls) {
      db.failNext("TRANSIENT");
      const error = expectErr(await call(), "TRANSIENT");
      expect(error.status).toBe(503);
      expect(error.retryable).toBe(true);
    }
  });
});

describe("authn/multi password hashes", () => {
  const BROKEN = "scrypt$abcd$zz";
  const STORED_THREE_PART =
    "scrypt$00112233445566778899aabbccddeeff$8cc0de9218d3d6723ae203a934c046cf2bb9aa70723c2cf4b1cf06ca35c89adb2684deb3f9719277742dab52a6a46adf5831f07ae075229fca420a7bb68a8692";
  const strong = { ...config, hashFormat: "scrypt2" as const };

  async function storedHashOf(db: ReturnType<typeof createFakePersistence>, username: string): Promise<string> {
    const row = expectOk(await db.findOne<{ id: string; passwordHash: string }>(USERS, { username }));
    return row?.passwordHash ?? "";
  }

  it("fails setup for a bootstrap hash that checks no password, without repeating it, and creates the user once the hash is fixed", async () => {
    const db = createFakePersistence();
    for (const passwordHash of [BROKEN, `${STORED_THREE_PART}$extra`]) {
      const failed = await createAuthnMulti(
        { ...config, bootstrap: { username: "admin", passwordHash, roles: ["admin"] } },
        db,
      ).then(
        () => "",
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      expect(failed).toContain("authn/multi: bootstrap.passwordHash checks no password");
      expect(failed).not.toContain(passwordHash);
    }
    expect(expectOk(await db.count(USERS, {}))).toBe(0);
    const fixed = await createAuthnMulti(
      { ...config, bootstrap: { username: "admin", passwordHash: hashPassword("bootstrap-pw"), roles: ["admin"] } },
      db,
    );
    expect(expectOk(await fixed.login({ username: "admin", password: "bootstrap-pw" }))).not.toBeNull();
  });

  it("still refuses a bootstrap hash that is no scrypt hash at all, or a scrypt2 hash outside the bounds", async () => {
    for (const passwordHash of ["plain", "scrypt$abcd", "scrypt2$65536$64$1$abcd$" + "ab".repeat(64)]) {
      await expect(
        createAuthnMulti(
          { ...config, bootstrap: { username: "admin", passwordHash, roles: [] } },
          createFakePersistence(),
        ),
        passwordHash,
      ).rejects.toThrow(/passwordHash must look like/);
    }
  });

  it("signs nobody in against a stored hash that checks no password, answers VALIDATION to changePassword and false to confirmPassword, and warns once per user", async () => {
    const db = createFakePersistence();
    const logger = recordingLogger();
    const a = await createAuthnMulti(config, db, Date.now, undefined, logger);
    const bob = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    expectOk(await db.updateOne(USERS, bob.id, { passwordHash: BROKEN }));
    for (const password of ["", "long-enough", "anything at all"])
      expect(expectOk(await a.login({ username: "bob", password }))).toBeNull();
    expectErr(await a.changePassword(bob.id, "anything at all", "a new password"), "VALIDATION");
    expect(expectOk(await a.confirmPassword(session?.token ?? "", "anything at all"))).toBe(false);
    expect(logger.warnings.map((w) => w.message)).toEqual([
      expect.stringContaining(`user ${bob.id} checks no password`) as unknown,
    ]);
    expect(logger.warnings[0]?.message).not.toContain(BROKEN);
    expectOk(await a.setPassword(bob.id, "a new password"));
    expect(expectOk(await a.login({ username: "bob", password: "a new password" }))).not.toBeNull();
  });

  it("keeps writing three-part hashes and never rehashes with hashFormat scrypt", async () => {
    const db = createFakePersistence();
    const a = await createAuthnMulti({ ...config, hashFormat: "scrypt" as const }, db);
    expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    expectOk(
      await db.createOne(USERS, {
        username: "old",
        passwordHash: STORED_THREE_PART,
        roles: [],
        active: true,
        createdAt: 0,
      }),
    );
    expect(await storedHashOf(db, "bob")).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(expectOk(await a.login({ username: "old", password: "correct horse battery" }))).not.toBeNull();
    expect(await storedHashOf(db, "old")).toBe(STORED_THREE_PART);
  });

  it("writes scrypt2 without hashFormat", async () => {
    const db = createFakePersistence();
    const a = await createAuthnMulti(config, db);
    expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    expect(await storedHashOf(db, "bob")).toMatch(/^scrypt2\$16384\$8\$5\$/);
  });

  it("with scrypt2, writes new hashes in it and rehashes an older one at the next successful login and password confirmation only", async () => {
    const db = createFakePersistence();
    const a = await createAuthnMulti(strong, db);
    const bob = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    expect(await storedHashOf(db, "bob")).toMatch(/^scrypt2\$16384\$8\$5\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expectOk(await a.setPassword(bob.id, "another password"));
    expect(await storedHashOf(db, "bob")).toMatch(/^scrypt2\$/);

    const old = expectOk(
      await db.createOne(USERS, {
        username: "old",
        passwordHash: STORED_THREE_PART,
        roles: [],
        active: true,
        createdAt: 0,
      }),
    );
    expect(expectOk(await a.login({ username: "old", password: "wrong password" }))).toBeNull();
    expect(await storedHashOf(db, "old")).toBe(STORED_THREE_PART);
    const session = expectOk(await a.login({ username: "old", password: "correct horse battery" }));
    expect(session?.identity.id).toBe(old.id);
    const rehashed = await storedHashOf(db, "old");
    expect(rehashed).toMatch(/^scrypt2\$16384\$8\$5\$/);
    expect(expectOk(await a.login({ username: "old", password: "correct horse battery" }))).not.toBeNull();
    expect(await storedHashOf(db, "old")).toBe(rehashed);

    expectOk(await db.updateOne(USERS, old.id, { passwordHash: STORED_THREE_PART }));
    expect(expectOk(await a.confirmPassword(session?.token ?? "", "correct horse battery"))).toBe(true);
    expect(await storedHashOf(db, "old")).toMatch(/^scrypt2\$/);
  });

  it("with scrypt2, does not let a rehash overwrite a password that changed while the login was checked", async () => {
    const db = createFakePersistence();
    const a = await createAuthnMulti(strong, db);
    const old = expectOk(
      await db.createOne(USERS, {
        username: "old",
        passwordHash: STORED_THREE_PART,
        roles: [],
        active: true,
        createdAt: 0,
      }),
    );
    const login = a.login({ username: "old", password: "correct horse battery" });
    expectOk(await a.setPassword(old.id, "changed meanwhile"));
    await login;
    expect(expectOk(await a.login({ username: "old", password: "changed meanwhile" }))).not.toBeNull();
  });

  it("with scrypt2, still signs in when the rehash cannot be stored, and warns without the hash", async () => {
    const db = createFakePersistence();
    const logger = recordingLogger();
    const a = await createAuthnMulti(
      strong,
      { ...db, updateMany: async () => err(failure("TRANSIENT", "store unavailable")) },
      Date.now,
      undefined,
      logger,
    );
    const old = expectOk(
      await db.createOne(USERS, {
        username: "old",
        passwordHash: STORED_THREE_PART,
        roles: [],
        active: true,
        createdAt: 0,
      }),
    );
    expect(expectOk(await a.login({ username: "old", password: "correct horse battery" }))?.identity.id).toBe(old.id);
    expect(await storedHashOf(db, "old")).toBe(STORED_THREE_PART);
    expect(logger.warnings.map((w) => w.message)).toEqual([
      `authn/multi: could not store the rehashed password of user ${old.id} (TRANSIENT: store unavailable); the next successful login tries again`,
    ]);
  });

  it("with scrypt switched back on, still signs in accounts that got a scrypt2 hash", async () => {
    const db = createFakePersistence();
    expectOk(await (await createAuthnMulti(strong, db)).createUser({ username: "bob", password: "long-enough" }));
    const back = await createAuthnMulti(config, db);
    expect(expectOk(await back.login({ username: "bob", password: "long-enough" }))).not.toBeNull();
    expect(await storedHashOf(db, "bob")).toMatch(/^scrypt2\$/);
  });
});

describe("authn/multi idle limit", () => {
  const idleConfig = { ...config, sessionTtlSeconds: 86400, idleTimeoutSeconds: 900 };

  function countingSessionWrites(db: Persistence): { db: Persistence; writes: () => number } {
    let writes = 0;
    return {
      db: {
        ...db,
        updateMany: (collection, filter, patch) => {
          if (collection === SESSIONS) writes += 1;
          return db.updateMany(collection, filter, patch);
        },
      },
      writes: () => writes,
    };
  }

  async function signedIn(options: { config?: typeof idleConfig | typeof config; db?: Persistence } = {}): Promise<{
    a: Awaited<ReturnType<typeof createAuthnMulti>>;
    token: string;
    clock: { t: number };
    db: Persistence;
    writes: () => number;
  }> {
    const clock = { t: 1_000_000 };
    const counted = countingSessionWrites(options.db ?? createFakePersistence());
    const a = await createAuthnMulti(options.config ?? idleConfig, counted.db, () => clock.t);
    expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    const session = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    return { a, token: session?.token ?? "", clock, db: counted.db, writes: counted.writes };
  }

  it("ends a session after the idle limit without a request and deletes it", async () => {
    const { a, token, clock, db } = await signedIn();
    clock.t += 901_000;
    expect(expectOk(await a.resolve(token))).toBeNull();
    expect(expectOk(await db.count(SESSIONS, {}))).toBe(0);
  });

  it("keeps a session with requests less than the idle limit apart until its fixed end", async () => {
    const { a, token, clock } = await signedIn({ config: { ...idleConfig, sessionTtlSeconds: 3600 } });
    for (let elapsed = 0; elapsed + 850_000 < 3_600_000; elapsed += 850_000) {
      clock.t += 850_000;
      expect(expectOk(await a.resolve(token))).not.toBeNull();
    }
    clock.t = 1_000_000 + 3_600_000;
    expect(expectOk(await a.resolve(token))).toBeNull();
  });

  it("writes the last request at most once a minute", async () => {
    const { a, token, clock, writes } = await signedIn();
    for (let i = 0; i < 30; i += 1) {
      clock.t += 10_000;
      expect(expectOk(await a.resolve(token))).not.toBeNull();
    }
    expect(writes()).toBe(5);
  });

  it("counts from the last stored request, so a session ends at most a minute before the limit after its last request", async () => {
    const { a, token, clock } = await signedIn();
    clock.t += 59_000;
    expect(expectOk(await a.resolve(token))).not.toBeNull();
    clock.t += 842_000;
    expect(expectOk(await a.resolve(token))).toBeNull();
  });

  it("leaves the idle clock running for a request that is no activity", async () => {
    const { a, token, clock, writes } = await signedIn();
    clock.t += 500_000;
    expect(expectOk(await a.resolveWithoutActivity(token))).toMatchObject({ claims: { username: "bob" } });
    clock.t += 401_000;
    expect(expectOk(await a.resolveWithoutActivity(token))).toBeNull();
    expect(writes()).toBe(0);
  });

  it("starts the idle clock of a session stored without a last request at its first request, with or without activity", async () => {
    const db = createFakePersistence();
    const { a, token, clock } = await signedIn({ db, config: { ...idleConfig } });
    expectOk(await db.updateMany(SESSIONS, {}, { lastSeenAt: null }));
    clock.t += 3_600_000;
    expect(expectOk(await a.resolveWithoutActivity(token))).not.toBeNull();
    clock.t += 899_000;
    expect(expectOk(await a.resolveWithoutActivity(token))).not.toBeNull();
    clock.t += 2_000;
    expect(expectOk(await a.resolve(token))).toBeNull();
  });

  it("without the setting, writes nothing on resolve and keeps an unused session until its fixed end", async () => {
    const db = createFakePersistence();
    const { a, token, clock, writes } = await signedIn({ db, config: { ...config, sessionTtlSeconds: 86400 } });
    const [row] = expectOk(await db.findMany<Record<string, unknown> & { id: string }>(SESSIONS, {})).items;
    expect(row?.lastSeenAt ?? null).toBeNull();
    clock.t += 86_000_000;
    expect(expectOk(await a.resolve(token))).not.toBeNull();
    expect(writes()).toBe(0);
    expect(expectOk(await a.sessionTimes(token))).toEqual({
      remainingSeconds: 400,
      idleTimeoutSeconds: null,
      idleRemainingSeconds: null,
    });
    clock.t += 400_000;
    expect(expectOk(await a.resolve(token))).toBeNull();
  });

  it("answers the session times, the idle end capped by the fixed end, without counting as activity", async () => {
    const { a, token, clock, writes } = await signedIn({ config: { ...idleConfig, sessionTtlSeconds: 1000 } });
    clock.t += 300_500;
    expect(expectOk(await a.sessionTimes(token))).toEqual({
      remainingSeconds: 699,
      idleTimeoutSeconds: 900,
      idleRemainingSeconds: 599,
    });
    clock.t += 300_000;
    expect(expectOk(await a.sessionTimes(token))).toEqual({
      remainingSeconds: 399,
      idleTimeoutSeconds: 900,
      idleRemainingSeconds: 299,
    });
    expect(expectOk(await a.resolve(token))).not.toBeNull();
    expect(expectOk(await a.sessionTimes(token))).toEqual({
      remainingSeconds: 399,
      idleTimeoutSeconds: 900,
      idleRemainingSeconds: 399,
    });
    expect(writes()).toBe(1);
    clock.t += 400_000;
    expect(expectOk(await a.sessionTimes(token))).toBeNull();
    expect(expectOk(await a.sessionTimes("no-such-token"))).toBeNull();
  });

  it("refuses a password confirmation and cleans up once the idle limit ended a session, keeping sessions without a stored request", async () => {
    const db = createFakePersistence();
    const { a, token, clock } = await signedIn({ db });
    const other = expectOk(await a.login({ username: "bob", password: "long-enough" }));
    const [, otherRow] = expectOk(await db.findMany<Record<string, unknown> & { id: string }>(SESSIONS, {})).items;
    expectOk(await db.updateMany(SESSIONS, { id: otherRow?.id }, { lastSeenAt: null }));
    clock.t += 901_000;
    expect(expectOk(await a.confirmPassword(token, "long-enough"))).toBe(false);
    expect(expectOk(await a.cleanupSessions())).toBe(1);
    expect(expectOk(await a.resolve(other?.token ?? ""))).not.toBeNull();
  });
});

describe("authn/multi structured refusals", () => {
  it("marks a wrong current password with the field current", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const user = expectOk(await a.createUser({ username: "bob", password: "long-enough" }));
    expect(expectErr(await a.changePassword(user.id, "wrong", "another-one"), "VALIDATION").details).toEqual({
      field: "current",
    });
  });

  it("marks every taken name with the field username, on create and on rename", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    expectOk(await a.createUser({ username: "max", password: "long-enough" }));
    const eve = expectOk(await a.createUser({ username: "eve", password: "long-enough" }));
    for (const username of ["max", "Max", " MAX "])
      expect(
        expectErr(await a.createUser({ username, password: "long-enough" }), "CONFLICT").details,
        username,
      ).toEqual({ field: "username", reason: "username" });
    expect(expectErr(await a.updateUser(eve.id, { username: "max" }), "CONFLICT").details).toEqual({
      field: "username",
      reason: "username",
    });
    expect(expectErr(await a.updateUser(eve.id, { username: "MAX" }), "CONFLICT").details).toEqual({
      field: "username",
      reason: "username",
    });
  });

  it("marks a name the database refuses after the check with the field username", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const race = await Promise.all([
      a.createUser({ username: "race", password: "long-enough" }),
      a.createUser({ username: "race", password: "long-enough" }),
    ]);
    const lost = race.find((r) => !r.ok);
    expect(lost && !lost.ok ? lost.error.details : null).toEqual({ field: "username", reason: "username" });
  });
});

describe("authn/multi folded names", () => {
  it("lets only one of two parallel creations of names that differ in letter case through", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    const race = await Promise.all([
      a.createUser({ username: "max", password: "long-enough" }),
      a.createUser({ username: "Max", password: "long-enough" }),
    ]);
    expect(race.filter((r) => r.ok)).toHaveLength(1);
    const lost = race.find((r) => !r.ok);
    expect(lost && !lost.ok ? lost.error : null).toMatchObject({
      code: "CONFLICT",
      details: { field: "username", reason: "username" },
    });
    expect(expectOk(await a.listUsers())).toHaveLength(1);
  });

  it("refuses to import a user whose name differs from a stored one only in letter case", async () => {
    const a = await createAuthnMulti(config, createFakePersistence());
    expectOk(await a.createUser({ username: "max", password: "long-enough" }));
    const refused = expectErr(
      await a.importUser({ id: "6f1c2a4e-8d3b-4c5a-9e7f-0a1b2c3d4e5f", username: "MAX", roles: [] }),
      "CONFLICT",
    );
    expect(refused.details).toEqual({ reason: "username" });
    expect(refused.message).toContain('already exists as "max"');
  });
});

describe("authn/multi steps without a session", () => {
  it("says that no valid session is present and what to do", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const steps = module.steps!(authn);
    const message = "authn: not authenticated, no valid session; sign in again";
    for (const name of [
      "changePassword",
      "listSessions",
      "endOtherSessions",
      "loadSession",
      "confirmPassword",
    ] as const) {
      const step = steps[name];
      if (typeof step !== "function") throw new Error(name);
      const result = await step(ctx());
      expect(result.ok ? result : { code: result.error.code, message: result.error.message }, name).toEqual({
        code: "UNAUTHENTICATED",
        message,
      });
    }
  });
});
