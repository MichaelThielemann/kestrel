import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LENGTH_LIMITS, SIGN_IN_NAME_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { foldName } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { Result } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createAuthnMulti, hashPassword, USERS, type AuthnMultiError, type Config } from "./impl.ts";
import module, { configSchema } from "./module.ts";

type Way = () => Promise<Result<unknown, AuthnMultiError>>;

const PASSWORD = "long enough";
const EMOJI = "\u{1F600}";
const LIMIT = LENGTH_LIMITS.accountName;
const configOf = (own: Record<string, unknown> = {}): Config => configSchema.parse({ minPasswordLength: 8, ...own });
const refused = (field: string, length: number, limit: number = LIMIT) => ({
  message: `authn/multi: ${field} has ${length} characters, more than the ${limit} allowed`,
  details: { reason: "too-long", field, limit },
  hint: `shorten it to at most ${limit} characters`,
});

async function setUp(own: Record<string, unknown> = {}) {
  const db = createFakePersistence();
  const authn = await createAuthnMulti(configOf(own), db);
  const stored = async (username: string, roles: string[] = []): Promise<string> =>
    expectOk(
      await db.createOne(USERS, {
        username,
        usernameKey: foldName(username),
        passwordHash: hashPassword(PASSWORD),
        roles,
        active: true,
        createdAt: 1,
      }),
    ).id;
  return { db, authn, stored };
}

describe("authn/multi: the length of an account name", () => {
  it("takes 200 characters on every way, counting one outside the first 65536 once, and signs in with it", async () => {
    const { authn } = await setUp();
    const names = [
      `a${EMOJI.repeat(LIMIT - 1)}`,
      `b${EMOJI.repeat(LIMIT - 1)}`,
      `c${EMOJI.repeat(LIMIT - 1)}`,
    ] as const;
    const { id } = expectOk(await authn.createUser({ username: names[0], password: PASSWORD }));
    expect(expectOk(await authn.updateUser(id, { username: names[1] })).username).toBe(names[1]);
    const imported = { id: randomUUID(), username: names[2], roles: [] };
    expect(expectOk(await authn.planImport(imported)).status).toBe("new");
    expect(expectOk(await authn.importUser(imported)).username).toBe(names[2]);
    expect(expectOk(await authn.login({ username: names[1], password: PASSWORD }))).not.toBeNull();
  });

  it("refuses one character more on every way and stores nothing", async () => {
    const { authn } = await setUp();
    const { id } = expectOk(await authn.createUser({ username: "max", password: PASSWORD }));
    for (const username of ["x".repeat(LIMIT + 1), EMOJI.repeat(LIMIT + 1)]) {
      const imported = { id: randomUUID(), username, roles: [] };
      const ways: Way[] = [
        () => authn.createUser({ username, password: PASSWORD }),
        () => authn.updateUser(id, { username }),
        () => authn.planImport(imported),
        () => authn.importUser(imported),
      ];
      for (const run of ways) {
        expect(expectErr(await run(), "VALIDATION")).toMatchObject(refused("username", LIMIT + 1));
      }
    }
    expect(expectOk(await authn.listUsers()).map(({ username }) => username)).toEqual(["max"]);
  });

  it("judges the corrected name, not the one that was sent", async () => {
    const { authn } = await setUp();
    const username = "x".repeat(LIMIT);
    expect(expectOk(await authn.createUser({ username: `  ${username}\u0007 `, password: PASSWORD })).username).toBe(
      username,
    );
  });

  it("does not create a first account of the configuration it would refuse elsewhere", async () => {
    const bootstrap = (username: string, roles: string[] = []) => ({
      bootstrap: { username, roles, passwordHash: hashPassword(PASSWORD) },
    });
    await expect(setUp(bootstrap("x".repeat(LIMIT + 1)))).rejects.toThrow(
      "authn/multi: bootstrap.username has 201 characters, more than the 200 allowed, so no first account can be created; shorten it in the configuration",
    );
    await expect(setUp(bootstrap("owner", ["admin", "x".repeat(LENGTH_LIMITS.roleName + 1)]))).rejects.toThrow(
      "authn/multi: bootstrap.roles.1 has 201 characters, more than the 200 allowed, so no first account can be created; shorten it in the configuration",
    );
  });
});

describe("authn/multi: an account stored under a longer name", () => {
  it("signs in with up to 320 characters, and with a name no account has so many are taken", async () => {
    const { db, authn, stored } = await setUp();
    const username = "x".repeat(SIGN_IN_NAME_MAX_LENGTH);
    await stored(username);
    expect(expectOk(await authn.login({ username, password: PASSWORD }))).not.toBeNull();
    const deps: Deps = {
      get: <T>(): T => boundaryCast<T>(db, "host"),
      find: () => undefined,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    };
    const instance = await module.setup(configOf(), deps);
    const login = definePipeline({ name: "login", steps: ["authn.login"] });
    const sent = (name: string) =>
      runPipeline(login, { body: { username: name, password: PASSWORD } }, { modules: [{ module, instance }] });
    expect((await sent(username)).status).toBe(200);
    expect((await sent(EMOJI.repeat(SIGN_IN_NAME_MAX_LENGTH))).status).toBe(401);
    expect((await sent(EMOJI.repeat(SIGN_IN_NAME_MAX_LENGTH + 1))).status).toBe(400);
  });

  it("changes its roles, its password and its state without another name", async () => {
    const { authn, stored } = await setUp();
    const username = "x".repeat(250);
    const id = await stored(username, ["editor"]);
    expect(expectOk(await authn.updateUser(id, { roles: ["admin"] }))).toMatchObject({ username, roles: ["admin"] });
    expect(expectOk(await authn.updateUser(id, { username, roles: ["editor"] }))).toMatchObject({
      username,
      roles: ["editor"],
    });
    expectOk(await authn.setPassword(id, "another password"));
    expectOk(await authn.setActive(id, false));
    expect(expectOk(await authn.getUser(id))).toMatchObject({ username, active: false });
  });

  it("can only be renamed to a name within the limit", async () => {
    const { authn, stored } = await setUp();
    const id = await stored("x".repeat(250));
    expect(expectErr(await authn.updateUser(id, { username: "x".repeat(240) }), "VALIDATION")).toMatchObject(
      refused("username", 240),
    );
    expect(expectOk(await authn.updateUser(id, { username: "max" })).username).toBe("max");
  });
});

describe("authn/multi: the length of a role name", () => {
  const limit = LENGTH_LIMITS.roleName;

  it("takes 200 characters on every way and refuses one more, naming the role by its place", async () => {
    const { authn } = await setUp();
    const role = EMOJI.repeat(limit);
    const { id } = expectOk(await authn.createUser({ username: "max", password: PASSWORD, roles: [` ${role} `] }));
    expect(expectOk(await authn.updateUser(id, { roles: ["editor", role] })).roles).toEqual(["editor", role]);
    const roles = ["editor", `${role}x`];
    const imported = { id: randomUUID(), username: "eve", roles };
    const ways: Way[] = [
      () => authn.createUser({ username: "eve", password: PASSWORD, roles }),
      () => authn.updateUser(id, { roles }),
      () => authn.planImport(imported),
      () => authn.importUser(imported),
    ];
    for (const run of ways) {
      expect(expectErr(await run(), "VALIDATION")).toMatchObject(refused("roles.1", limit + 1, limit));
    }
  });

  it("keeps a longer role an account already has when its other roles change", async () => {
    const { authn, stored } = await setUp();
    const role = "x".repeat(limit + 1);
    const id = await stored("max", [role]);
    expect(expectOk(await authn.updateUser(id, { roles: [role, "editor"] })).roles).toEqual([role, "editor"]);
    expect(expectErr(await authn.updateUser(id, { roles: [role, `${role}y`] }), "VALIDATION").details).toEqual({
      reason: "too-long",
      field: "roles.1",
      limit,
    });
  });
});

describe("authn/multi: a longer name or role stored in a form a write corrects", () => {
  const { roleName } = LENGTH_LIMITS;

  it("keeps the long role when another one is added, and stores it corrected", async () => {
    const { authn, stored } = await setUp();
    const role = "r".repeat(roleName + 1);
    const id = await stored("max", [`${role} `]);
    expect(expectOk(await authn.updateUser(id, { roles: [`${role} `, "editor"] })).roles).toEqual([role, "editor"]);
    expect(expectErr(await authn.updateUser(id, { roles: [role, `${role}s`] }), "VALIDATION")).toMatchObject(
      refused("roles.1", roleName + 2, roleName),
    );
  });

  it("takes the long name when it is sent back with a role change, and judges any other", async () => {
    const { authn, stored } = await setUp();
    const name = "x".repeat(250);
    const id = await stored(` ${name}`);
    expect(
      expectErr(await authn.updateUser(id, { username: `${name}y`, roles: ["editor"] }), "VALIDATION"),
    ).toMatchObject(refused("username", 251));
    expect(expectOk(await authn.updateUser(id, { username: ` ${name}`, roles: ["editor"] }))).toMatchObject({
      username: name,
      roles: ["editor"],
    });
    expect(expectOk(await authn.login({ username: name, password: PASSWORD }))).not.toBeNull();
  });
});

describe("authn/multi: the length of a password", () => {
  it("counts characters, so six emoji are no twelve", async () => {
    const { authn } = await setUp({ minPasswordLength: 12 });
    expectErr(await authn.createUser({ username: "max", password: EMOJI.repeat(6) }), "VALIDATION");
    expectOk(await authn.createUser({ username: "max", password: EMOJI.repeat(12) }));
  });
});
