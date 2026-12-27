import { describe, expect, it } from "vitest";
import {
  AUTHN_STEP_KEYS,
  authnStepsContractTests,
  writesByStepOf,
} from "@michaelthielemann/kestrel-contracts/authn.steps.contract.test";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, TriggerKind } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { hashPassword } from "./impl.ts";
import { ACCOUNT_HEADER, OTHER_ACCOUNT_REASON } from "@michaelthielemann/kestrel-contracts/helpers/session";
import module, { configSchema } from "./module.ts";

authnStepsContractTests(async () => {
  const instance = await boot();
  return {
    modules: [{ module, instance }],
    credentials: { username: "admin", password: "secret" },
    sessionTtlSeconds: 60,
    writesByStep: writesByStepOf("authn", module.describe!(instance), AUTHN_STEP_KEYS),
  };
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
  const config = configSchema.parse({
    username: "admin",
    passwordHash: hashPassword("secret"),
    sessionTtlSeconds: 60,
    roles: ["admin"],
  });
  return module.setup(config, deps);
}

function problems(details: Record<string, unknown> | undefined): Array<{ path: string; message: string }> {
  return boundaryCast<{ problems: Array<{ path: string; message: string }> }>(details, "json").problems;
}

const loginPipeline = definePipeline({ name: "login", steps: ["authn.login"] });
const identifyPipeline = definePipeline({ name: "identify", steps: ["authn.identifyUser"] });
const requirePipeline = definePipeline({ name: "require", steps: ["authn.requireUser"] });
const loadIdentityPipeline = definePipeline({
  name: "loadIdentity",
  steps: ["authn.requireUser", "authn.loadIdentity"],
});
const logoutPipeline = definePipeline({ name: "logout", steps: ["authn.requireUser", "authn.logout"] });

describe("authn/single module steps via runPipeline", () => {
  it("login, identifyUser, requireUser, loadIdentity and logout round-trip", async () => {
    const instance = await boot();

    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username: "admin", password: "secret" } },
      { modules: [{ module, instance }] },
    );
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
    const res = await runPipeline(
      loginPipeline,
      { body: { username: "admin", password: "wrong" } },
      { modules: [{ module, instance }] },
    );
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
    const res = await runPipeline(
      loginPipeline,
      { body: { username: ["a"], password: "x" } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(problems(res.details)[0]?.path).toBe("$.username");
  });

  it("login answers 400 VALIDATION on an unexpected field (additionalProperties: false)", async () => {
    const instance = await boot();
    const res = await runPipeline(
      loginPipeline,
      { body: { username: "admin", password: "secret", extra: true } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(problems(res.details)[0]?.path).toBe("$.extra");
  });
});

describe("authn/single account names at sign-in", () => {
  it("refuses a username longer than 320 characters", async () => {
    const instance = await boot();
    const run = await runPipeline(
      loginPipeline,
      { body: { username: "x".repeat(321), password: "secret" } },
      { modules: [{ module, instance }] },
    );
    expect(run).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("takes a one-time code of 64 characters and refuses one more", async () => {
    const instance = await boot();
    const sent = async (code: string) =>
      (
        await runPipeline(
          loginPipeline,
          { body: { username: "admin", password: "secret", code } },
          { modules: [{ module, instance }] },
        )
      ).status;
    expect(await sent("\u{1F600}".repeat(64))).toBe(200);
    expect(await sent("1".repeat(65))).toBe(400);
  });

  it("refuses to start with a username no sign-in could name, and takes one of 320 characters", async () => {
    const start = (username: string) =>
      module.setup(configSchema.parse({ username, passwordHash: hashPassword("secret") }), deps);
    await expect(start(`${"\u{1F600}".repeat(320)}a`)).rejects.toThrow(
      "authn/single: username has 321 characters, more than the 320 allowed at a sign-in, so nobody could sign in; shorten it in the configuration",
    );
    await expect(start("\u{1F600}".repeat(320))).resolves.toBeDefined();
  });

  it("accepts a scrypt2 hash in the config, and fails setup for a hash that checks no password", async () => {
    expect(
      configSchema.safeParse({ username: "admin", passwordHash: hashPassword("secret", { format: "scrypt2" }) })
        .success,
    ).toBe(true);
    expect(configSchema.safeParse({ username: "admin", passwordHash: "bcrypt$abcd" }).success).toBe(false);
    await expect(
      module.setup(configSchema.parse({ username: "admin", passwordHash: "scrypt$abcd$zz" }), deps),
    ).rejects.toThrow(/authn\/single: passwordHash checks no password/);
  });
});

describe("authn/single: authn.identifyActor", () => {
  const pipeline = definePipeline({ name: "actAs", steps: ["load.entry", "authn.identifyActor", "seen.identity"] });
  async function actAs(userId: string, kind: TriggerKind = "event") {
    const instance = await boot();
    let seen: unknown;
    const res = await runPipeline(
      pipeline,
      { trigger: { kind, name: "transfer.test" } },
      {
        modules: [{ module, instance }],
        steps: {
          "load.entry": async (ctx: Context) => ok({ ...ctx, actor: { userId } }),
          "seen.identity": async (ctx: Context) => {
            seen = ctx.identity;
            return ok(ctx);
          },
        },
        writes: { "load.entry": ["actor"] },
      },
    );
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

type ClaimsSchema = {
  properties: Record<string, { type: string; items?: { type: string } }>;
  required: string[];
  additionalProperties: boolean;
};

function declaredClaims(instance: unknown, step: "login" | "loadIdentity"): ClaimsSchema {
  const described = boundaryCast<
    Record<string, { output: { properties: Record<string, { properties?: { claims: ClaimsSchema } } & ClaimsSchema> } }>
  >(module.describe!(boundaryCast<never>(instance, "host")), "host");
  const output = described[step]?.output;
  if (!output) throw new Error(`${step} declares no output`);
  const claims =
    step === "login"
      ? output.properties.identity?.properties?.claims
      : boundaryCast<ClaimsSchema>(output.properties.claims, "host");
  if (!claims) throw new Error(`${step} declares no claims`);
  return claims;
}

function conforms(value: unknown, schema: { type: string; items?: { type: string } }): boolean {
  if (schema.type === "array") return Array.isArray(value) && value.every((item) => typeof item === schema.items?.type);
  return typeof value === schema.type;
}

function expectDeclared(claims: Record<string, unknown>, schema: ClaimsSchema): void {
  expect(Object.keys(claims).sort()).toEqual(Object.keys(schema.properties).sort());
  expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
  for (const [key, property] of Object.entries(schema.properties))
    expect(conforms(claims[key], property), key).toBe(true);
}

describe("authn/single declared claims", () => {
  it("login and loadIdentity declare every claim the identity carries, and require each of them", async () => {
    const instance = await boot();
    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username: "admin", password: "secret" } },
      { modules: [{ module, instance }] },
    );
    expect(loggedIn.status).toBe(200);
    const login = boundaryCast<{ token: string; identity: { claims: Record<string, unknown> } }>(
      loggedIn.result,
      "json",
    );
    expectDeclared(login.identity.claims, declaredClaims(instance, "login"));

    const loaded = await runPipeline(
      loadIdentityPipeline,
      { headers: { authorization: `Bearer ${login.token}` } },
      { modules: [{ module, instance }] },
    );
    expect(loaded.status).toBe(200);
    expectDeclared(
      boundaryCast<{ claims: Record<string, unknown> }>(loaded.result, "json").claims,
      declaredClaims(instance, "loadIdentity"),
    );
    expect(declaredClaims(instance, "loadIdentity")).toEqual(declaredClaims(instance, "login"));
  });
});

describe("authn/single account named by the request", () => {
  it("passes the configured user, refuses any other account, and answers 401 without a session", async () => {
    const instance = await boot();
    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username: "admin", password: "secret" } },
      { modules: [{ module, instance }] },
    );
    const authorization = `Bearer ${boundaryCast<{ token: string }>(loggedIn.result, "json").token}`;
    for (const pipeline of [identifyPipeline, requirePipeline]) {
      const run = (headers: Record<string, string>) =>
        runPipeline(pipeline, { headers }, { modules: [{ module, instance }] });
      expect((await run({ authorization, [ACCOUNT_HEADER]: "admin" })).status).toBe(200);
      expect(await run({ authorization, [ACCOUNT_HEADER]: "someone-else" })).toMatchObject({
        status: 409,
        code: "CONFLICT",
        details: { reason: OTHER_ACCOUNT_REASON },
      });
      expect((await run({ [ACCOUNT_HEADER]: "admin" })).status).toBe(401);
    }
  });
});

describe("authn/single account names a header cannot carry as they are", () => {
  it.each(["Łukasz", "admin "])("passes the configured user %j named percent-encoded", async (username) => {
    const instance = await module.setup(configSchema.parse({ username, passwordHash: hashPassword("secret") }), deps);
    const loggedIn = await runPipeline(
      loginPipeline,
      { body: { username, password: "secret" } },
      { modules: [{ module, instance }] },
    );
    const authorization = `Bearer ${boundaryCast<{ token: string }>(loggedIn.result, "json").token}`;
    const res = await runPipeline(
      requirePipeline,
      { headers: { authorization, [ACCOUNT_HEADER]: encodeURIComponent(username) } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
  });
});
