import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineModule } from "@michaelthielemann/kestrel";
import type { Context } from "@michaelthielemann/kestrel/context";
import { ok } from "@michaelthielemann/kestrel/result";
import authz from "@michaelthielemann/kestrel-authz-roles";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { found, idOf, MAY, PASSWORD, ROLES, site, stopSites, type Options } from "./accountSite.fixture.ts";

const OTHER_PASSWORD = "another-long-enough-password";
const BEYOND = { status: 403, code: "FORBIDDEN", details: { reason: "account-beyond-rights" } };

function gate(runs = 1) {
  let left = runs;
  let reached = () => {};
  let open = () => {};
  const waiting = new Promise<void>((resolve) => (reached = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  const module = defineModule({
    name: "custom/gate",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => ({}),
    steps: () => ({
      wait: async (ctx: Context) => {
        left -= 1;
        if (left === 0) reached();
        await opened;
        return ok(ctx);
      },
    }),
    describe: () => ({
      wait: { effect: "none", summary: "waits until the test lets it go on", reads: [], writes: [] },
    }),
  });
  return { module, waiting, open: () => open() };
}

describe("an account that changes while a request of it is on its way", () => {
  const start = async (runs?: number) => {
    const held = gate(runs);
    const late = [...MAY, "custom.wait"];
    const at = await site({
      own: held.module,
      pipelines: {
        lateUpdate: [...late, { atomic: ["authn.updateUser"] }],
        lateActivate: [...late, "authn.activateUser"],
        latePassword: [...late, "authn.setPassword"],
        lateCreate: [...late, "authn.createUser"],
      },
    });
    const owner = await at.login("first");
    const manager = await at.add(owner, "manager", ["manager"]);
    const member = await at.add(owner, "member", ["member"]);
    return { at, held, owner, manager, member, token: await at.login("manager") };
  };
  type Late = Awaited<ReturnType<typeof start>>;
  const demote = async ({ at, owner, manager }: Late) =>
    expect((await at.run("updateUser", { token: owner, id: manager, body: { roles: ["member"] } })).status).toBe(200);
  const stored = async ({ at, owner }: Late, id: string) =>
    (await at.run("updateUser", { token: owner, id, body: { username: `seen-${id}` } })).result;

  it("does not give itself the roles back that it lost meanwhile", async () => {
    const f = await start();
    const own = f.at.run("lateUpdate", { token: f.token, id: f.manager, body: { roles: ["manager"] } });
    await f.held.waiting;
    await demote(f);
    f.held.open();
    expect(await own).toMatchObject({ status: 403, details: { reason: "role-beyond-rights", roles: ["manager"] } });
    expect(await stored(f, f.manager)).toMatchObject({ roles: ["member"] });
  });

  it("does not activate itself again", async () => {
    const f = await start();
    const own = f.at.run("lateActivate", { token: f.token, id: f.manager });
    await f.held.waiting;
    expect((await f.at.run("siteDeactivates", { id: f.manager, kind: "cron" })).status).toBe(200);
    f.held.open();
    expect(await own).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(await f.at.login("manager")).toBeUndefined();
  });

  it("changes no other account and creates none with the rights it had", async () => {
    const f = await start(2);
    const other = await f.at.add(f.owner, "other", ["manager"]);
    const password = f.at.run("latePassword", { token: f.token, id: other, body: { password: OTHER_PASSWORD } });
    const created = f.at.run("lateCreate", {
      token: f.token,
      body: { username: "accomplice", password: PASSWORD, roles: ["manager"] },
    });
    await f.held.waiting;
    await demote(f);
    f.held.open();
    expect(await password).toMatchObject(BEYOND);
    expect(await created).toMatchObject({ status: 403, details: { reason: "role-beyond-rights", roles: ["manager"] } });
  });
});

describe("an account that gets more rights while its password is being set", () => {
  it("keeps the password it had", async () => {
    const at = await site();
    const owner = await at.login("first");
    await at.add(owner, "manager", ["manager"]);
    const token = await at.login("manager");
    for (const username of ["one", "two", "three"]) {
      const id = await at.add(owner, username, ["member"]);
      const [set, promoted] = await Promise.all([
        at.run("setPassword", { token, id, body: { password: OTHER_PASSWORD } }),
        at.run("updateUser", { token: owner, id, body: { roles: ["owner"] } }),
      ]);
      expect(promoted.status).toBe(200);
      expect(set).toMatchObject(BEYOND);
      expect(await at.login(username, OTHER_PASSWORD)).toBeUndefined();
      expect(await at.login(username)).toBeDefined();
    }
  });
});

describe("an account whose role the configuration no longer declares", () => {
  it("is left to those who may do everything", async () => {
    const dir = tempDir("kestrel-accounts-");
    const before = await site({ dir });
    const first = await before.login("first");
    await before.add(first, "manager", ["manager"]);
    const second = await before.add(first, "second", ["owner"]);
    await stopSites();

    const renamed = await site({
      dir,
      roles: { boss: ["*"], manager: ["users.manage", "pages.*"], member: ["pages.read"] },
    });
    const manager = await renamed.login("manager");
    expect(
      await renamed.run("setPassword", { token: manager, id: second, body: { password: OTHER_PASSWORD } }),
    ).toMatchObject(BEYOND);
    expect(
      await renamed.run("createUser", {
        token: manager,
        body: { username: "early", password: PASSWORD, roles: ["owner"] },
      }),
    ).toMatchObject({ status: 403, details: { reason: "role-beyond-rights", roles: ["owner"] } });
    await stopSites();

    const restored = await site({ dir });
    expect(await restored.login("second", OTHER_PASSWORD)).toBeUndefined();
    expect(await idOf(restored, await restored.login("second"))).toBe(second);
  });
});

describe("a pipeline that fixes a role with more rights than its callers", () => {
  const hire = (roles: string, before: string[]) =>
    site({ pipelines: { hire: [...before, `authn.createUserWithRoles:${roles}`] } });

  it("is named by a finding with the roles that get those rights through it", async () => {
    const findings = found(await hire("owner", MAY), "fixed-role-beyond-caller");
    expect(findings).toMatchObject([{ pipeline: "hire" }]);
    expect(findings[0]).toMatchObject({
      message: expect.stringMatching(/"hire".*"owner".*"manager"/) as unknown,
      hint: expect.stringContaining("authz.require") as unknown,
    });
    expect(findings[0]).not.toMatchObject({ message: expect.stringContaining('"member"') as unknown });
  });

  it("is named when every signed-in account may run it", async () => {
    expect(
      found(await hire("manager", ["authn.requireUser", "authz.requireRole"]), "fixed-role-beyond-caller"),
    ).toMatchObject([{ message: expect.stringContaining('"member"') as unknown }]);
  });

  it("is not named when its callers have all the rights of the role, or the role manages no users", async () => {
    expect(found(await hire("manager", MAY), "fixed-role-beyond-caller")).toEqual([]);
    expect(found(await hire("member", MAY), "fixed-role-beyond-caller")).toEqual([]);
  });
});

describe("a password reset with a token of the site", () => {
  const TOKEN = "sent-by-mail";
  const reset = (writes: string[], own: (ctx: Context, id: string) => Context, account: { id: string }) =>
    defineModule({
      name: "custom/reset",
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      setup: async () => ({}),
      steps: () => ({
        redeem: async (ctx: Context) =>
          ctx.params.token === TOKEN ? ok(own(ctx, account.id)) : ctx.fail("FORBIDDEN", "the link is no longer valid"),
      }),
      describe: () => ({
        redeem: {
          effect: "write",
          summary: "checks and uses up the token of a mailed link",
          reads: ["params.token"],
          writes,
        },
      }),
    });
  const resetting: Options = {
    paths: { reset: "/reset/:token" },
    pipelines: {
      reset: ["custom.redeem", "authn.setPassword", "authn.activateUser", "authz.fields:resets?shape=item"],
    },
    rights: [
      "authz",
      authz,
      {
        roles: ROLES,
        publicWrites: ["login", "signUp", "reset"],
        permissionlessPipelines: ["me"],
        anonymousFields: { signUps: ["id", "roles"], resets: ["ok"] },
      },
    ],
  };
  const body = { password: OTHER_PASSWORD };

  it("goes on as the site's own run once the step that checked the token says so", async () => {
    const account = { id: "" };
    const at = await site({
      ...resetting,
      own: reset(
        ["params.id", "trigger"],
        (ctx, id) => ({ ...ctx, params: { ...ctx.params, id }, trigger: { kind: "event", name: "password-reset" } }),
        account,
      ),
    });
    const owner = await at.login("first");
    account.id = await at.add(owner, "forgetful", ["manager"]);
    await at.run("siteDeactivates", { id: account.id, kind: "cron" });
    expect(await at.run("reset", { params: { token: randomUUID() }, body })).toMatchObject({ status: 403 });
    expect(await at.login("forgetful", OTHER_PASSWORD)).toBeUndefined();
    expect(await at.run("reset", { params: { token: TOKEN }, body })).toMatchObject({
      status: 200,
      result: { ok: true },
    });
    expect(await at.login("forgetful", OTHER_PASSWORD)).toBeDefined();
  });

  it("does not replace the password an administrator sets at the same time", async () => {
    const account = { id: "" };
    const at = await site({
      ...resetting,
      own: reset(
        ["params.id", "trigger"],
        (ctx, id) => ({ ...ctx, params: { ...ctx.params, id }, trigger: { kind: "event", name: "password-reset" } }),
        account,
      ),
    });
    const owner = await at.login("first");
    account.id = await at.add(owner, "forgetful", ["manager"]);
    const [linked, set] = await Promise.all([
      at.run("reset", { params: { token: TOKEN }, body }),
      at.run("setPassword", { token: owner, id: account.id, body: { password: "the-one-of-the-owner" } }),
    ]);
    expect(set.status).toBe(200);
    expect([200, 409]).toContain(linked.status);
    expect(await at.login("forgetful", OTHER_PASSWORD)).toBeUndefined();
    expect(await at.login("forgetful", "the-one-of-the-owner")).toBeDefined();
  });

  it("is refused as a request without a sign-in otherwise", async () => {
    const account = { id: "" };
    const at = await site({
      ...resetting,
      own: reset(["params.id"], (ctx, id) => ({ ...ctx, params: { ...ctx.params, id } }), account),
    });
    account.id = await at.add(await at.login("first"), "forgetful", ["manager"]);
    expect(await at.run("reset", { params: { token: TOKEN }, body })).toMatchObject(BEYOND);
  });
});
