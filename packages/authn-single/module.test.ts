import { describe, expect, it } from "vitest";
import { AUTHN_STEP_KEYS, authnStepsContractTests, writesByStepOf } from "@michaelthielemann/kestrel-contracts/authn.steps.contract.test";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, TriggerKind } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { hashPassword } from "./impl.ts";
import module, { configSchema } from "./module.ts";

authnStepsContractTests(async () => {
  const instance = await boot();
  return { modules: [{ module, instance }], credentials: { username: "admin", password: "secret" }, sessionTtlSeconds: 60, writesByStep: writesByStepOf("authn", module.describe!(instance), AUTHN_STEP_KEYS) };
});

const deps: Deps = {
  get<T>(contract: Contract<T>): T {
    throw new Error(`no provider for "${contract.name}"`);
  },
  find: () => undefined,
  logger: silentLogger,
  root: process.cwd(),
  eventTriggers: [],
};

async function boot() {
  const config = configSchema.parse({ username: "admin", passwordHash: hashPassword("secret"), sessionTtlSeconds: 60, roles: ["admin"] });
  return module.setup(config, deps);
}

function problems(details: Record<string, unknown> | undefined): Array<{ path: string; message: string }> {
  return boundaryCast<{ problems: Array<{ path: string; message: string }> }>(details, "json").problems;
}

const loginPipeline = definePipeline({ name: "login", steps: ["authn.login"] });
const identifyPipeline = definePipeline({ name: "identify", steps: ["authn.identifyUser"] });
const requirePipeline = definePipeline({ name: "require", steps: ["authn.requireUser"] });
const loadIdentityPipeline = definePipeline({ name: "loadIdentity", steps: ["authn.requireUser", "authn.loadIdentity"] });
const logoutPipeline = definePipeline({ name: "logout", steps: ["authn.requireUser", "authn.logout"] });

describe("authn/single module steps via runPipeline", () => {
  it("login, identifyUser, requireUser, loadIdentity and logout round-trip", async () => {
    const instance = await boot();

    const loggedIn = await runPipeline(loginPipeline, { body: { username: "admin", password: "secret" } }, { modules: [{ module, instance }] });
    expect(loggedIn.status).toBe(200);
    const token = boundaryCast<{ token: string }>(loggedIn.result, "json").token;
    const headers = { authorization: `Bearer ${token}` };

    const identified = await runPipeline(identifyPipeline, { headers }, { modules: [{ module, instance }] });
    expect(identified.status).toBe(200);

    const required = await runPipeline(requirePipeline, { headers }, { modules: [{ module, instance }] });
    expect(required.status).toBe(200);

    const loaded = await runPipeline(loadIdentityPipeline, { headers }, { modules: [{ module, instance }] });
    expect(loaded.status).toBe(200);
    expect(boundaryCast<{ id: string }>(loaded.result, "json").id).toBe("admin");

    const loggedOut = await runPipeline(logoutPipeline, { headers }, { modules: [{ module, instance }] });
    expect(loggedOut.status).toBe(200);
  });

  it("login answers 401 UNAUTHENTICATED on wrong credentials", async () => {
    const instance = await boot();
    const res = await runPipeline(loginPipeline, { body: { username: "admin", password: "wrong" } }, { modules: [{ module, instance }] });
    expect(res.status).toBe(401);
    expect(res.code).toBe("UNAUTHENTICATED");
  });

  it("requireUser answers 401 UNAUTHENTICATED without a token", async () => {
    const instance = await boot();
    const res = await runPipeline(requirePipeline, {}, { modules: [{ module, instance }] });
    expect(res.status).toBe(401);
  });

  it("login answers 400 VALIDATION when a field has the wrong type", async () => {
    const instance = await boot();
    const res = await runPipeline(loginPipeline, { body: { username: ["a"], password: "x" } }, { modules: [{ module, instance }] });
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(problems(res.details)[0]?.path).toBe("$.username");
  });

  it("login answers 400 VALIDATION on an unexpected field (additionalProperties: false)", async () => {
    const instance = await boot();
    const res = await runPipeline(loginPipeline, { body: { username: "admin", password: "secret", extra: true } }, { modules: [{ module, instance }] });
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(problems(res.details)[0]?.path).toBe("$.extra");
  });
});

describe("authn/single account names at sign-in", () => {
  it("refuses a username longer than 320 characters", async () => {
    const instance = await boot();
    const run = await runPipeline(loginPipeline, { body: { username: "x".repeat(321), password: "secret" } }, { modules: [{ module, instance }] });
    expect(run).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("accepts a scrypt2 hash in the config, and hands its logger to the module for a hash that checks no password", async () => {
    expect(configSchema.safeParse({ username: "admin", passwordHash: hashPassword("secret", { format: "scrypt2" }) }).success).toBe(true);
    expect(configSchema.safeParse({ username: "admin", passwordHash: "bcrypt$abcd" }).success).toBe(false);
    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (message: string) => void warnings.push(message) };
    await module.setup(configSchema.parse({ username: "admin", passwordHash: "scrypt$abcd$zz" }), { ...deps, logger });
    expect(warnings).toEqual([expect.stringContaining("authn/single: passwordHash checks no password") as unknown]);
  });
});

describe("authn/single: authn.identifyActor", () => {
  const pipeline = definePipeline({ name: "actAs", steps: ["load.entry", "authn.identifyActor", "seen.identity"] });
  async function actAs(userId: string, kind: TriggerKind = "event") {
    const instance = await boot();
    let seen: unknown;
    const res = await runPipeline(pipeline, { trigger: { kind, name: "transfer.test" } }, {
      modules: [{ module, instance }],
      steps: {
        "load.entry": async (ctx: Context) => ok({ ...ctx, actor: { userId } }),
        "seen.identity": async (ctx: Context) => {
          seen = ctx.identity;
          return ok(ctx);
        },
      },
      writes: { "load.entry": ["actor"] },
    });
    return { res, seen };
  }

  it("writes the identity of the one configured user", async () => {
    const { res, seen } = await actAs("admin");
    expect(res.status).toBe(200);
    expect(seen).toEqual({ id: "admin", claims: { roles: ["admin"] } });
  });

  it("refuses any other user with 401 and any trigger but an event with 403", async () => {
    expect((await actAs("someone")).res.code).toBe("UNAUTHENTICATED");
    expect((await actAs("admin", "http")).res.code).toBe("FORBIDDEN");
    expect((await actAs("admin", "cron")).res.code).toBe("FORBIDDEN");
  });
});
