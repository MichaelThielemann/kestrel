import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, TriggerKind } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { AuthnMulti, PublicUser } from "./impl.ts";
import module, { configSchema } from "./module.ts";

async function setUp(): Promise<AuthnMulti> {
  const db = createFakePersistence();
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(db, "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      contract.name === PERSISTENCE.name ? boundaryCast<T>(db, "host") : undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  return boundaryCast<AuthnMulti>(await module.setup(configSchema.parse({ minPasswordLength: 8 }), deps), "host");
}

const actingPipeline = definePipeline({
  name: "actAs",
  steps: ["load.entry", "authn.identifyActor"],
});
const importPipeline = definePipeline({
  name: "importUser",
  steps: ["authn.importUser"],
});
const planPipeline = definePipeline({
  name: "planUser",
  steps: ["authn.planImport", "check.record"],
});
const loginPipeline = definePipeline({ name: "login", steps: ["authn.login"] });

function actAs(instance: AuthnMulti, userId: string | undefined, kind: TriggerKind = "event") {
  const entry = (ctx: Context) => (userId === undefined ? ok(ctx) : ok({ ...ctx, actor: { userId } }));
  return runPipeline(
    actingPipeline,
    { trigger: { kind, name: "transfer.test" } },
    {
      modules: [{ module, instance }],
      steps: { "load.entry": async (ctx: Context) => entry(ctx) },
      writes: { "load.entry": ["actor?"] },
    },
  );
}

async function created(instance: AuthnMulti, username: string, roles: string[] = []): Promise<PublicUser> {
  const user = await instance.createUser({
    username,
    password: "long-enough",
    roles,
  });
  if (!user.ok) throw new Error(user.error.message);
  return user.value;
}

function importUser(instance: AuthnMulti, id: string, body: Record<string, unknown>) {
  return runPipeline(
    importPipeline,
    { trigger: { kind: "event", name: "transfer.test" }, params: { id }, body },
    { modules: [{ module, instance }] },
  );
}

async function plan(instance: AuthnMulti, id: string, body: Record<string, unknown>): Promise<ImportCheck | undefined> {
  let seen: ImportCheck | undefined;
  const record = async (ctx: Context) => {
    seen = ctx.importCheck;
    return ok(ctx);
  };
  const res = await runPipeline(
    planPipeline,
    { trigger: { kind: "event", name: "transfer.test" }, params: { id }, body },
    { modules: [{ module, instance }], steps: { "check.record": record } },
  );
  expect(res.status).toBe(200);
  return seen;
}

describe("authn.identifyActor", () => {
  it("writes the acting user's identity with the roles the account holds at that moment", async () => {
    const instance = await setUp();
    const anna = await created(instance, "anna", ["editor", "publisher"]);
    const seen: unknown[] = [];
    const run = () =>
      runPipeline(
        definePipeline({
          name: "actAs",
          steps: ["load.entry", "authn.identifyActor", "seen.identity"],
        }),
        { trigger: { kind: "event", name: "transfer.test" } },
        {
          modules: [{ module, instance }],
          steps: {
            "load.entry": async (ctx: Context) => ok({ ...ctx, actor: { userId: anna.id } }),
            "seen.identity": async (ctx: Context) => {
              seen.push(ctx.identity);
              return ok(ctx);
            },
          },
          writes: { "load.entry": ["actor"] },
        },
      );
    expect((await run()).status).toBe(200);
    await instance.updateUser(anna.id, { roles: ["editor"] });
    expect((await run()).status).toBe(200);
    expect(seen).toEqual([
      {
        id: anna.id,
        claims: { username: "anna", roles: ["editor", "publisher"] },
      },
      { id: anna.id, claims: { username: "anna", roles: ["editor"] } },
    ]);
  });

  it("refuses a deactivated, an unknown and an absent acting user with 401", async () => {
    const instance = await setUp();
    const anna = await created(instance, "anna");
    await instance.setActive(anna.id, false);
    expect((await actAs(instance, anna.id)).code).toBe("UNAUTHENTICATED");
    expect((await actAs(instance, randomUUID())).code).toBe("UNAUTHENTICATED");
    expect((await actAs(instance, undefined)).code).toBe("UNAUTHENTICATED");
  });

  it.each(["http", "cron"] as const)("refuses a run started by a %s trigger with 403", async (kind) => {
    const instance = await setUp();
    const anna = await created(instance, "anna");
    const res = await actAs(instance, anna.id, kind);
    expect(res.status).toBe(403);
    expect(res.code).toBe("FORBIDDEN");
  });
});

describe("authn.importUser", () => {
  it("creates the user under the given id, deactivated, with the given roles and no password anyone can sign in with", async () => {
    const instance = await setUp();
    const id = randomUUID();
    const res = await importUser(instance, id, {
      username: " Bea ",
      roles: ["editor"],
      active: true,
    });
    expect(res.status).toBe(200);
    expect(res.result).toMatchObject({
      id,
      username: "Bea",
      roles: ["editor"],
      active: false,
    });
    expect((await instance.getUser(id)).ok).toBe(true);
    await instance.setActive(id, true);
    for (const password of ["", "long-enough", id])
      expect(
        (await runPipeline(loginPipeline, { body: { username: "Bea", password } }, { modules: [{ module, instance }] }))
          .status,
      ).not.toBe(200);
  });

  it("answers 409 with the reason exists for a taken id and username for a taken name", async () => {
    const instance = await setUp();
    const anna = await created(instance, "anna");
    const taken = await importUser(instance, anna.id, { username: "other" });
    expect(taken.status).toBe(409);
    expect(taken.details).toMatchObject({ reason: "exists" });
    const named = await importUser(instance, randomUUID(), {
      username: "anna",
    });
    expect(named.status).toBe(409);
    expect(named.details).toMatchObject({ reason: "username" });
  });

  it.each([
    ["a path", "../users"],
    ["a slash", "a/b"],
    ["an encoded slash", "%2f"],
    ["a NUL", `${randomUUID().slice(0, 35)}\0`],
    ["an upper-case UUID", randomUUID().toUpperCase()],
    ["an over-long value", `${randomUUID()}${"0".repeat(4096)}`],
    ["an empty id", ""],
  ])("refuses %s as id with 400 and stores nothing", async (_label, id) => {
    const instance = await setUp();
    const res = await importUser(instance, id, { username: "hostile" });
    expect(res.status).toBe(400);
    const users = await instance.listUsers();
    expect(users.ok && users.value).toEqual([]);
  });

  it.each(["password", "passwordHash"])("refuses an entry carrying %s with 400 and stores nothing", async (field) => {
    const instance = await setUp();
    const res = await importUser(instance, randomUUID(), { username: "dora", [field]: "scrypt$planted" });
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    const users = await instance.listUsers();
    expect(users.ok && users.value).toEqual([]);
    const planned = await runPipeline(
      planPipeline,
      {
        trigger: { kind: "event", name: "transfer.test" },
        params: { id: randomUUID() },
        body: { username: "dora", [field]: "x" },
      },
      { modules: [{ module, instance }], steps: { "check.record": async (ctx: Context) => ok(ctx) } },
    );
    expect(planned.status).toBe(400);
  });

  it("refuses an empty name or role with 400", async () => {
    const instance = await setUp();
    expect((await importUser(instance, randomUUID(), { username: "  " })).status).toBe(400);
    expect(
      (
        await importUser(instance, randomUUID(), {
          username: "cleo",
          roles: [" "],
        })
      ).status,
    ).toBe(400);
  });
});

describe("authn.planImport", () => {
  it("answers new for a user neither the id nor the name matches", async () => {
    const instance = await setUp();
    await created(instance, "anna");
    expect(await plan(instance, randomUUID(), { username: "bea", roles: [] })).toEqual({ status: "new" });
  });

  it("matches the same id: unchanged for the same name, roles and flag, changed otherwise", async () => {
    const instance = await setUp();
    const anna = await created(instance, "anna", ["editor", "publisher"]);
    expect(
      await plan(instance, anna.id, {
        username: "anna",
        roles: ["publisher", "editor"],
        active: true,
      }),
    ).toEqual({ status: "unchanged", existingId: anna.id });
    expect(await plan(instance, anna.id, { username: "anna", roles: ["editor"] })).toEqual({
      status: "changed",
      existingId: anna.id,
      reason: "differs",
    });
    expect(
      await plan(instance, anna.id, {
        username: "anna",
        roles: ["editor", "publisher"],
        active: false,
      }),
    ).toEqual({ status: "changed", existingId: anna.id, reason: "differs" });
  });

  it("matches by the name trimmed, in NFC and ignoring letter case, when the id is unknown", async () => {
    const instance = await setUp();
    const rene = await created(instance, "René");
    expect(await plan(instance, randomUUID(), { username: " René ", roles: [] })).toEqual({
      status: "unchanged",
      existingId: rene.id,
    });
    expect(await plan(instance, randomUUID(), { username: "rené", roles: [] })).toEqual({
      status: "changed",
      existingId: rene.id,
      reason: "differs",
    });
    expect(await plan(instance, randomUUID(), { username: "anna", roles: [] })).toEqual({ status: "new" });
  });

  it("answers conflict when the id names one account and the name another", async () => {
    const instance = await setUp();
    const anna = await created(instance, "anna");
    await created(instance, "bea");
    expect(await plan(instance, anna.id, { username: "bea", roles: [] })).toEqual({
      status: "conflict",
      existingId: anna.id,
      reason: "username",
    });
  });

  it("refuses an id that is not a lower-case UUID with 400", async () => {
    const instance = await setUp();
    const res = await runPipeline(
      planPipeline,
      {
        trigger: { kind: "event", name: "transfer.test" },
        params: { id: "../x" },
        body: { username: "anna" },
      },
      {
        modules: [{ module, instance }],
        steps: { "check.record": async (ctx: Context) => ok(ctx) },
      },
    );
    expect(res.status).toBe(400);
  });
});

describe("the steps that change the stored account of an imported entry", () => {
  const STEPS = ["authn.updateImportedUser", "authn.deactivateImportedUser", "authn.activateImportedUser"] as const;

  async function changeAs(
    step: (typeof STEPS)[number],
    between: (instance: AuthnMulti, anna: PublicUser) => Promise<unknown> = async () => undefined,
    expected: (instance: AuthnMulti, compared: string | undefined) => Promise<string | undefined> = async (_, state) =>
      state,
  ) {
    const instance = await setUp();
    const anna = await created(instance, "anna", ["editor"]);
    if (step === "authn.activateImportedUser") expectOk(await instance.setActive(anna.id, false));
    const states: Array<string | undefined> = [];
    const answer = await runPipeline(
      definePipeline({
        name: "changeUser",
        steps: ["authn.planImport", "check.load", step, "check.see", step],
      }),
      {
        trigger: { kind: "event", name: "transfer.test" },
        params: { id: anna.id },
        body: { username: "anna", roles: ["publisher"] },
      },
      {
        modules: [{ module, instance }],
        steps: {
          "check.load": async (ctx: Context) => {
            await between(instance, anna);
            states.push(ctx.accountState);
            const expectedAccountState = await expected(instance, ctx.accountState);
            return ok({ ...ctx, ...(expectedAccountState === undefined ? {} : { expectedAccountState }) });
          },
          "check.see": async (ctx: Context) => {
            states.push(ctx.accountState);
            return ok(ctx);
          },
        },
        writes: { "check.load": ["expectedAccountState?"] },
      },
    );
    return { answer, states, stored: expectOk(await instance.getUser(anna.id)), instance };
  }

  it.each([
    [STEPS[0], { roles: ["publisher"], active: true }],
    [STEPS[1], { roles: ["editor"], active: false }],
    [STEPS[2], { roles: ["editor"], active: true }],
  ])("%s changes it in the state the check compared, and not again in that state", async (step, left) => {
    const { answer, states, stored } = await changeAs(step);
    expect(stored).toMatchObject(left);
    expect(states).toEqual([expect.any(String), expect.any(String)]);
    expect(states[1]).not.toBe(states[0]);
    expect(answer).toMatchObject({ status: 409, code: "CONFLICT", details: { reason: "account-changed" } });
  });

  it.each(STEPS)(
    "%s leaves it alone when a role was taken away since, also where it would change nothing",
    async (step) => {
      const { answer, states, stored } = await changeAs(step, (instance, { id }) =>
        instance.updateUser(id, { roles: [] }),
      );
      expect(answer).toMatchObject({ status: 409, details: { reason: "account-changed" } });
      expect(states).toHaveLength(1);
      expect(stored).toMatchObject({ roles: [], active: step !== "authn.activateImportedUser" });
    },
  );

  it("authn.updateImportedUser refuses the state of another account for the one params.id names, and changes neither", async () => {
    provesObjectBinding("authn/multi", "updateImportedUser");
    let berta = "";
    const { answer, states, stored, instance } = await changeAs(
      "authn.updateImportedUser",
      async (authn) => {
        berta = (await created(authn, "berta", ["editor"])).id;
      },
      async (authn) => {
        const planned = expectOk(await authn.planImport({ id: berta, username: "berta", roles: ["editor"] }));
        return planned.accountState;
      },
    );
    expect(answer).toMatchObject({ status: 409, code: "CONFLICT", details: { reason: "account-changed" } });
    expect(states).toHaveLength(1);
    expect(stored).toMatchObject({ username: "anna", roles: ["editor"], active: true });
    expect(expectOk(await instance.getUser(berta))).toMatchObject({ username: "berta", roles: ["editor"] });
  });

  it.each(STEPS)("%s says the same of an account that is gone", async (step) => {
    const { answer, stored } = await changeAs(step, (instance, { id }) => instance.deleteUser(id));
    expect(answer).toMatchObject({ status: 409, details: { reason: "account-changed" } });
    expect(stored).toBeNull();
  });

  it.each(STEPS)("%s changes nothing without an expected state", async (step) => {
    const { answer, states, stored } = await changeAs(step, undefined, async () => undefined);
    expect(answer).toMatchObject({ status: 500, code: "INTERNAL" });
    expect(states).toHaveLength(1);
    expect(stored).toMatchObject({ roles: ["editor"], active: step !== "authn.activateImportedUser" });
  });
});
