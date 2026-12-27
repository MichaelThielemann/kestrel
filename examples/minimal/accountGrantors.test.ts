import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineModule } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok } from "@michaelthielemann/kestrel/result";
import { AUTHZ } from "@michaelthielemann/kestrel-contracts/authz";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { BOOTSTRAP, found, idOf, MAY, PASSWORD, site, stopSites, type Json } from "./accountSite.fixture.ts";

const RECOVERED = "a-password-set-by-the-operator";

describe("the last account that can give a role to another one", () => {
  it("is neither stripped of its role nor deactivated, although another account still manages users", async () => {
    const at = await site();
    const owner = await at.login("first");
    const id = await idOf(at, owner);
    await at.add(owner, "manager", ["manager"]);
    const refused = { status: 409, code: "LAST_GRANTOR", details: { roles: ["owner"] } };
    expect(await at.run("updateUser", { token: owner, id, body: { roles: ["manager"] } })).toMatchObject(refused);
    expect(await at.run("siteDeactivates", { id, kind: "cron" })).toMatchObject(refused);
    expect(await idOf(at, owner)).toBe(id);

    await at.add(owner, "second", ["owner"]);
    expect((await at.run("updateUser", { token: owner, id, body: { roles: ["manager"] } })).status).toBe(200);
  });

  it("leaves the refusal for the last account that manages users as it was", async () => {
    const at = await site();
    const owner = await at.login("first");
    await at.add(owner, "member", ["member"]);
    expect(
      await at.run("updateUser", { token: owner, id: await idOf(at, owner), body: { roles: ["member"] } }),
    ).toMatchObject({ status: 409, code: "LAST_ADMIN" });
  });
});

describe("a role no active account can give", () => {
  const stranded = async (dir: string) => {
    await site({ dir, authnConfig: { bootstrap: { ...BOOTSTRAP, roles: ["manager"] } } });
    await stopSites();
  };

  it("is named by a finding, and none is while there is an account that can", async () => {
    const dir = tempDir("kestrel-account-grantors-");
    await stranded(dir);
    const at = await site({ dir });
    const findings = found(at, "role-not-grantable");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      message: expect.stringContaining('"owner"') as unknown,
      hint: expect.stringContaining("recovery") as unknown,
    });
    expect(found(await site(), "role-not-grantable")).toEqual([]);
  });

  it("is given by a recovery that names it, once, with a log line and an event", async () => {
    const dir = tempDir("kestrel-account-grantors-");
    await stranded(dir);
    const authnConfig = {
      bootstrap: BOOTSTRAP,
      recovery: { username: "first", passwordHash: hashPassword(RECOVERED), roles: ["owner"] },
    };
    const at = await site({ dir, authnConfig });
    const token = await at.login("first", RECOVERED);
    const id = await idOf(at, token);
    expect((await at.run("me", { token })).result).toMatchObject({ claims: { roles: ["owner"] } });
    await expect.poll(() => at.raised.map(({ event }) => event).sort()).toEqual(["user.passwordSet", "user.rolesSet"]);
    expect(
      at.raised.every(
        (event) => event.id === id && JSON.stringify(event.identity) === JSON.stringify({ id: "recovery" }),
      ),
    ).toBe(true);
    expect(at.lines.join("\n")).toMatch(/recovery gave account "first" the roles "owner" in place of "manager"/);
    expect(found(at, "role-not-grantable")).toEqual([]);

    await at.add(token, "second", ["owner"]);
    expect((await at.run("updateUser", { token, id, body: { roles: ["member"] } })).status).toBe(200);
    await stopSites();
    const again = await site({ dir, authnConfig });
    expect((await again.run("me", { token: await again.login("first", RECOVERED) })).result).toMatchObject({
      claims: { roles: ["member"] },
    });
    expect(again.raised).toEqual([]);
  });

  it("is left alone by a recovery that misspells it", async () => {
    const dir = tempDir("kestrel-account-grantors-");
    await stranded(dir);
    const at = await site({
      dir,
      authnConfig: { recovery: { username: "first", passwordHash: hashPassword(RECOVERED), roles: ["ovner"] } },
    });
    expect(await at.login("first", RECOVERED)).toBeUndefined();
    expect((await at.run("me", { token: await at.login("first") })).result).toMatchObject({
      claims: { roles: ["manager"] },
    });
    expect(at.lines.join("\n")).toMatch(/recovery\.roles names "ovner".*nothing was changed.*owner, manager, member/);
  });
});

describe("a pipeline that fixes the roles of the accounts it creates", () => {
  const signUp = (roles: string, before: string[] = []) => ({
    signUp: [...before, `authn.createUserWithRoles:${roles}`, "authz.fields:signUps?shape=item"],
  });

  it("gives them to a caller without an identity, and refuses roles the request names", async () => {
    const at = await site({ pipelines: signUp("member") });
    const signed = await at.run("signUp", { body: { username: `new-${randomUUID()}`, password: PASSWORD } });
    expect(signed).toMatchObject({ status: 200, result: { roles: ["member"] } });
    for (const roles of [["owner"], ["member"], []]) {
      expect(
        await at.run("signUp", { body: { username: `new-${randomUUID()}`, password: PASSWORD, roles } }),
      ).toMatchObject({ status: 400, code: "VALIDATION", details: { reason: "roles-fixed", field: "roles" } });
    }
    expect(await at.run("signUp", { body: { username: "x".repeat(400), password: PASSWORD } })).toMatchObject({
      status: 400,
      details: { reason: "too-long", field: "username" },
    });
    expect(found(at, "open-admin-sign-up")).toEqual([]);
  });

  it("is named by a finding when anyone gets an account that manages users", async () => {
    expect(found(await site({ pipelines: signUp("member,manager") }), "open-admin-sign-up")).toMatchObject([
      { pipeline: "signUp", message: expect.stringContaining('"manager"') as unknown },
    ]);
    expect(found(await site({ pipelines: signUp("manager", MAY) }), "open-admin-sign-up")).toEqual([]);
  });

  it("does not boot with a role nobody declares or without one", async () => {
    await expect(site({ pipelines: signUp("membre") })).rejects.toThrow(
      /declares no role "membre".*owner, manager, member/,
    );
    await expect(site({ pipelines: signUp("member,") })).rejects.toThrow(/a role name is empty/);
  });
});

describe("a module that grants rights and cannot compare them", () => {
  const plain = defineModule({
    name: "authz/plain",
    provides: [AUTHZ],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => ({
      can: async (identity: { claims: Json }, permission: string) =>
        ok(boundaryCast<string[]>(identity.claims.roles, "json").includes("manager") || permission === "pages.read"),
    }),
  });

  it("leaves accounts to those who hold the admin permission, and is named by a finding that says what remains", async () => {
    const open = ["authn.requireUser"];
    const pipelines = {
      signUp: ["authn.createUser"],
      createUser: [...open, "authn.createUser"],
      updateUser: [...open, { atomic: ["authn.updateUser"] }],
      setPassword: [...open, "authn.setPassword"],
    };
    const at = await site({
      rights: ["custom", plain, {}],
      authnConfig: { bootstrap: { ...BOOTSTRAP, roles: ["manager"] } },
      pipelines,
    });
    const manager = await at.login("first");
    const member = await at.add(manager, "member", ["member"]);
    const other = await at.add(manager, "other", []);
    const token = await at.login("member");
    expect(await at.run("setPassword", { token, id: other, body: { password: RECOVERED } })).toMatchObject({
      status: 403,
      details: { reason: "account-beyond-rights" },
    });
    expect(await at.run("updateUser", { token, id: member, body: { roles: ["member", "manager"] } })).toMatchObject({
      status: 403,
      details: { reason: "role-beyond-rights", roles: ["manager"] },
    });
    expect(
      (await at.run("updateUser", { token, id: member, body: { username: "renamed", roles: ["member"] } })).status,
    ).toBe(200);
    expect((await at.run("setPassword", { token: manager, id: other, body: { password: RECOVERED } })).status).toBe(
      200,
    );
    expect(found(at, "rights-not-compared")).toMatchObject([
      {
        message: expect.stringContaining('"users.manage"') as unknown,
        hint: expect.stringContaining("rights@1") as unknown,
      },
    ]);
  });
});
