import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountsContractTests } from "@michaelthielemann/kestrel-contracts/accounts.contract.test";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Rights } from "@michaelthielemann/kestrel-contracts/rights";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { ok } from "@michaelthielemann/kestrel/result";
import { createAuthnMulti, type AuthnMulti } from "./impl.ts";

const ROLES: Readonly<Record<string, readonly string[]>> = {
  admin: ["manage", "write", "read"],
  manager: ["manage", "read"],
  editor: ["write", "read"],
  member: [],
};
const granted = (identity: Identity | undefined): string[] =>
  (Array.isArray(identity?.claims.roles) ? identity.claims.roles : []).flatMap((role) => ROLES[String(role)] ?? []);
const authz: Authz = { can: async (identity, permission) => ok(granted(identity).includes(permission)) };
const rights: Rights = {
  covers: async (identity, other) => ok(granted(other).every((right) => granted(identity).includes(right))),
  listRoles: () => Object.keys(ROLES),
  rolesWith: (permissions) =>
    Object.keys(ROLES).filter((role) => permissions.every((permission) => ROLES[role]?.includes(permission))),
};
const config = {
  identifier: "username",
  minPasswordLength: 8,
  sessionTtlSeconds: 100,
  adminPermission: "manage",
  hashFormat: "scrypt",
} as const;

const store = (withRights: Rights | undefined = rights, withAuthz: Authz | undefined = authz) =>
  createAuthnMulti(config, createFakePersistence(), Date.now, withAuthz, undefined, withRights);

async function account(authn: AuthnMulti, ...roles: string[]): Promise<Identity> {
  const created = expectOk(await authn.createUser({ username: randomUUID(), password: "long-enough", roles }));
  return { id: created.id, claims: { username: created.username, roles } };
}

accountsContractTests(async () => {
  const accounts = await store();
  return {
    accounts,
    administrator: await account(accounts, "admin"),
    member: await account(accounts, "member"),
    unknown: randomUUID(),
  };
});

describe("the rights an account needs to change another one", () => {
  it("count for a deactivated account as for an active one", async () => {
    const authn = await store();
    const [admin, manager] = [await account(authn, "admin"), await account(authn, "manager")];
    await account(authn, "admin");
    expectOk(await authn.setActive(admin.id, false));
    expect(expectOk(await authn.mayChange(manager, admin.id))).toBe(false);
  });

  it("are asked once for all accounts with the same roles", async () => {
    let asked = 0;
    const authn = await store({
      ...rights,
      covers: (identity, other) => ((asked += 1), rights.covers(identity, other)),
    });
    const manager = await account(authn, "manager");
    const others = [
      await account(authn, "editor", "member"),
      await account(authn, "member", "editor"),
      await account(authn),
    ];
    const users = expectOk(await authn.listUsers()).filter((user) =>
      [manager, ...others].some(({ id }) => id === user.id),
    );
    asked = 0;
    const verdicts = expectOk(await authn.changeable(manager, users));
    expect(users.map((user, i) => [user.id, verdicts[i]]).sort()).toEqual(
      [[manager.id, true], ...others.map(({ id }, i) => [id, i === 2])].sort(),
    );
    expect(asked).toBe(2);
  });

  it("are not judged when they cannot be read", async () => {
    const failing: Rights = { ...rights, covers: async () => err(failure("TRANSIENT", "unreachable")) };
    const broken = await store(failing);
    const [manager, target] = [await account(broken, "manager"), await account(broken, "admin")];
    expectErr(await broken.mayChange(manager, target.id), "TRANSIENT");
    expectErr(await broken.rolesBeyond(manager, ["member"]), "TRANSIENT");
    expectErr(await broken.changeable(manager, expectOk(await broken.listUsers())), "TRANSIENT");
    expectErr(await broken.deleteUser(target.id), "TRANSIENT");
    const alone = await store(failing);
    expectErr(await alone.deleteUser((await account(alone, "admin")).id), "LAST_ADMIN");
  });

  it("are none without a module that grants rights", async () => {
    const authn = await createAuthnMulti(config, createFakePersistence());
    const [one, other] = [await account(authn), await account(authn, "admin")];
    expect(expectOk(await authn.mayChange(one, other.id))).toBe(true);
    expect(expectOk(await authn.rolesBeyond(one, ["admin"]))).toEqual([]);
  });
});

describe("the roles an account may give", () => {
  it("are those whose rights it has; the ones the account holds already are no gift", async () => {
    const authn = await store();
    const [manager, editor] = [await account(authn, "manager"), await account(authn, "editor")];
    expect(expectOk(await authn.rolesBeyond(manager, ["member", "editor", "admin"]))).toEqual(["editor", "admin"]);
    expect(expectOk(await authn.rolesBeyond(undefined, ["member"]))).toEqual([]);
    expect(expectOk(await authn.rolesBeyond(manager, ["editor"], editor.id))).toEqual([]);
    expect(expectOk(await authn.rolesBeyond(manager, ["editor", "admin"], editor.id))).toEqual(["admin"]);
  });

  it("are named all when only together they grant more", async () => {
    const together: Rights = {
      ...rights,
      covers: async (_identity, other) => ok(!Array.isArray(other.claims.roles) || other.claims.roles.length < 2),
    };
    const authn = await store(together);
    expect(expectOk(await authn.rolesBeyond(await account(authn, "manager"), ["member", "editor"]))).toEqual([
      "member",
      "editor",
    ]);
  });
});

describe("the last account that can give a role", () => {
  it("cannot be deleted, deactivated or stripped of it while it is the last one", async () => {
    const authn = await store();
    const admin = await account(authn, "admin");
    await account(authn, "manager");
    const idle = await account(authn, "admin");
    expectOk(await authn.setActive(idle.id, false));
    const refusals = [
      expectErr(await authn.deleteUser(admin.id), "LAST_GRANTOR"),
      expectErr(await authn.setActive(admin.id, false), "LAST_GRANTOR"),
      expectErr(await authn.updateUser(admin.id, { roles: ["manager"] }), "LAST_GRANTOR"),
    ];
    for (const refusal of refusals) {
      expect(refusal).toMatchObject({ status: 409, details: { roles: ["admin", "editor"] } });
    }
    expectOk(await authn.updateUser(admin.id, { roles: ["admin", "member"] }));
    expectOk(await authn.setActive(idle.id, true));
    expectOk(await authn.deleteUser(admin.id));
  });

  it("does not hold back an account that could not give the role before", async () => {
    const authn = await store();
    const [manager, editor] = [await account(authn, "manager"), await account(authn, "editor")];
    expect(expectOk(await authn.ungrantableRoles())).toEqual(["admin", "editor"]);
    expectOk(await authn.deleteUser(editor.id));
    expectErr(await authn.deleteUser(manager.id), "LAST_ADMIN");
  });

  it("is asked for nothing while there is no account", async () => {
    expect(expectOk(await (await store()).ungrantableRoles())).toEqual([]);
  });
});
