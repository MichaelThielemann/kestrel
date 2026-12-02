import { describe, it, expect } from "vitest";
import { authnContractTests } from "@michaelthielemann/kestrel-contracts/authn.contract.test";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { Authz } from "@michaelthielemann/kestrel-contracts/authz";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { ok, type Result } from "@michaelthielemann/kestrel/result";
import { createAuthnMulti, hashPassword, tokenFromHeaders, SESSIONS, USERS } from "./impl.ts";
import module from "./module.ts";

const config = { identifier: "username" as const, minPasswordLength: 8, sessionTtlSeconds: 60, adminPermission: "users.manage" };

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
    const race = await Promise.all([a.createUser({ username: "race", password: "long-enough" }), a.createUser({ username: "race", password: "long-enough" })]);
    expect(race.filter((r) => r.ok)).toHaveLength(1);
    const lost = race.find((r) => !r.ok);
    expect(lost && !lost.ok ? lost.error : null).toMatchObject({ code: "CONFLICT", message: 'authn/multi: user "race" already exists' });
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
      const created = expectOk(await db.createOne(USERS, { username: row.username, passwordHash: hashPassword(row.password), roles: [], active: true, createdAt: 0 }));
      ids[row.username] = created.id;
    }
    const who = async (email: string, password: string) => expectOk(await a.login({ email, password }))?.identity.id ?? null;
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
    expect(expectOk(await a.updateUser(bob.id, { username: "bobby" }))).toMatchObject({ id: bob.id, username: "bobby", roles: [] });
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

function recordingLogger(): Logger & { warnings: Array<{ message: string; data?: Record<string, unknown> }>; infos: string[] } {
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
    const custom: Authz = { can: async (identity, permission) => ok(permission === "site.owner" && Array.isArray(identity.claims.roles) && identity.claims.roles.includes("admin")) };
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
    await createAuthnMulti(config, db, Date.now, adminAuthz, { step() {}, info: (message) => void infos.push(message), error() {} });
    expect(infos).toHaveLength(1);
  });
});

const ctx = (overrides: { payload?: Record<string, unknown>; params?: Record<string, string>; headers?: Record<string, string> } = {}) =>
  createContext({ trigger: { kind: "http", name: "t" }, payload: overrides.payload ?? {}, params: overrides.params ?? {}, headers: overrides.headers ?? {} });

describe("authn/multi module steps", () => {
  it("login: UNAUTHENTICATED on wrong credentials, ok on right ones", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    const login = module.steps!(authn).login;
    expect(expectErr(await login(ctx({ payload: { username: "bob", password: "wrong" } })), "UNAUTHENTICATED").details).toEqual({ username: "bob" });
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
    const step = expectOk(await updateUser(ctx({ params: { id: user.id }, payload: { username: "bobby", roles: ["editor"] } })));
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
    expectErr(await changePassword(ctx({ payload: { currentPassword: "long-enough", newPassword: "another-one" } })), "UNAUTHENTICATED");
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
      () => steps.changePassword({ ...ctx({ payload: { currentPassword: "a", newPassword: "long-enough" } }), identity: { id: "someid", claims: {} } }),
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
