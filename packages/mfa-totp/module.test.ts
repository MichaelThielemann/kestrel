import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AUTHN } from "@michaelthielemann/kestrel-contracts/authn";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import {
  createAuthnFake,
  fakeAuthnSteps,
  FAKE_AUTHN_WRITES,
} from "@michaelthielemann/kestrel-contracts/testing/fakeAuthn";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { ok } from "@michaelthielemann/kestrel/result";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { base32Decode, totp } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

async function boot(enforce: "all" | "none" = "all") {
  const authn = createAuthnFake("alice", "long-enough");
  const logout = authn.logout.bind(authn);
  let loggedOut = 0;
  authn.logout = async (token) => {
    loggedOut += 1;
    return logout(token);
  };
  const providers = new Map<string, unknown>([
    [PERSISTENCE.name, createFakePersistence()],
    [AUTHN.name, authn],
  ]);
  const deps: Deps = {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: () => undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const instance = await module.setup(configSchema.parse({ issuer: "Example CMS", secretKey: KEY, enforce }), deps);
  const options = { modules: [{ module, instance }], steps: fakeAuthnSteps(authn), writes: FAKE_AUTHN_WRITES };
  return { authn, options, loggedOut: () => loggedOut };
}

const login = definePipeline({ name: "login", steps: ["authn.login", "mfa.check"] });
const setup = definePipeline({ name: "setupSecondFactor", steps: ["mfa.startSetup"] });
const reset = definePipeline({ name: "resetSecondFactor", steps: ["authn.requireUser", "mfa.reset"] });
const listEnrolled = definePipeline({ name: "secondFactorUsers", steps: ["mfa.listEnrolled"] });
const listFactorStates = definePipeline({ name: "secondFactorStates", steps: ["mfa.listFactorStates"] });
const forget = definePipeline({ name: "forgetSecondFactor", steps: ["mfa.forget"] });

const tokenOf = (result: unknown) => boundaryCast<{ token: string }>(result, "json").token;

describe("mfa/totp steps", () => {
  it("refuses a sign-in that still needs a factor with its own code, ends the session the password opened, and sends no cookie", async () => {
    const { options, loggedOut } = await boot();
    const refused = await runPipeline(login, { body: { username: "alice", password: "long-enough" } }, options);
    expect(refused).toMatchObject({
      status: 401,
      code: "SECOND_FACTOR_SETUP_REQUIRED",
      details: { username: "alice" },
    });
    expect(refused.headers).toBeUndefined();
    expect(loggedOut()).toBe(1);
  });

  it("sets a factor up, confirms it with the login, answers the recovery codes once, and then wants a code every time", async () => {
    const { authn, options } = await boot();
    const started = await runPipeline(setup, { body: { username: "alice", password: "long-enough" } }, options);
    expect(started.status).toBe(200);
    const { secret, uri } = boundaryCast<{ secret: string; uri: string }>(started.result, "json");
    expect(uri).toContain(`secret=${secret}`);
    expect(
      await runPipeline(setup, { body: { username: "alice", password: "wrong-password" } }, options),
    ).toMatchObject({ status: 401, details: { username: "alice" } });

    const code = totp(base32Decode(secret), Math.floor(Date.now() / 30_000));
    const confirmed = await runPipeline(login, { body: { username: "alice", password: "long-enough", code } }, options);
    expect(confirmed.status).toBe(200);
    expect(boundaryCast<{ recoveryCodes: string[] }>(confirmed.result, "json").recoveryCodes).toHaveLength(10);
    expect(confirmed.headers?.["set-cookie"]).toMatch(/^__Host-kestrel_token=/);
    expect((await authn.resolve(tokenOf(confirmed.result))).ok).toBe(true);

    const needsCode = await runPipeline(login, { body: { username: "alice", password: "long-enough" } }, options);
    expect(needsCode).toMatchObject({ status: 401, code: "SECOND_FACTOR_REQUIRED" });
    const replayed = await runPipeline(login, { body: { username: "alice", password: "long-enough", code } }, options);
    expect(replayed).toMatchObject({ status: 401, code: "UNAUTHENTICATED", details: { username: "alice" } });
    expect((await runPipeline(setup, { body: { username: "alice", password: "long-enough" } }, options)).status).toBe(
      409,
    );

    expect((await runPipeline(listEnrolled, {}, options)).result).toEqual(["alice"]);

    expect((await runPipeline(forget, { body: { id: "alice" } }, options)).status).toBe(200);
    expect((await runPipeline(login, { body: { username: "alice", password: "long-enough" } }, options)).code).toBe(
      "SECOND_FACTOR_SETUP_REQUIRED",
    );
  });

  it("answers whether an enrollment code was given when setup needs one", async () => {
    const { options } = await boot();
    const issue = definePipeline({ name: "issueEnrollmentCode", steps: ["mfa.reset"] });
    expect((await runPipeline(issue, { params: { id: "alice" } }, options)).status).toBe(200);
    const missing = await runPipeline(setup, { body: { username: "alice", password: "long-enough" } }, options);
    expect(missing).toMatchObject({
      status: 403,
      code: "ENROLLMENT_CODE_REQUIRED",
      details: { enrollmentCodeGiven: false },
    });
    const wrong = await runPipeline(
      setup,
      { body: { username: "alice", password: "long-enough", enrollmentCode: "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA" } },
      options,
    );
    expect(wrong).toMatchObject({
      status: 403,
      code: "ENROLLMENT_CODE_REQUIRED",
      details: { enrollmentCodeGiven: true },
    });
  });

  it("lists each user's second-factor state, so a reset account shows its pending setup while listEnrolled leaves it out", async () => {
    const { options } = await boot();
    expect((await runPipeline(listFactorStates, {}, options)).result).toEqual({});
    const issue = definePipeline({ name: "issueEnrollmentCode", steps: ["mfa.reset"] });
    expect((await runPipeline(issue, { params: { id: "bob" } }, options)).status).toBe(200);
    const started = await runPipeline(setup, { body: { username: "alice", password: "long-enough" } }, options);
    const { secret } = boundaryCast<{ secret: string }>(started.result, "json");
    expect((await runPipeline(listFactorStates, {}, options)).result).toEqual({ alice: "pending", bob: "pending" });
    const code = totp(base32Decode(secret), Math.floor(Date.now() / 30_000));
    expect(
      (await runPipeline(login, { body: { username: "alice", password: "long-enough", code } }, options)).status,
    ).toBe(200);
    const listed = await runPipeline(listFactorStates, {}, options);
    expect(listed.status).toBe(200);
    expect(listed.result).toEqual({ alice: "confirmed", bob: "pending" });
    expect((await runPipeline(listEnrolled, {}, options)).result).toEqual(["alice"]);
  });

  it("resets another account's factor, but not the caller's own", async () => {
    const { options } = await boot("none");
    const signedIn = await runPipeline(login, { body: { username: "alice", password: "long-enough" } }, options);
    const headers = { authorization: `Bearer ${tokenOf(signedIn.result)}` };
    expect((await runPipeline(reset, { headers, params: { id: "alice" } }, options)).status).toBe(400);
    const reset200 = await runPipeline(reset, { headers, params: { id: "bob" } }, options);
    expect(reset200.status).toBe(200);
    expect(boundaryCast<{ enrollmentCode: string }>(reset200.result, "json").enrollmentCode).toMatch(
      /^[A-Z2-7]{5}(-[A-Z2-7]{5}){4}$/,
    );
  });
});

describe("mfa/totp at boot", () => {
  it("boots behind authn-multi and authz-roles, with a routed setup and a reset that ends the user's sessions", async () => {
    const { boot: bootKestrel } = await import("@michaelthielemann/kestrel");
    const persistence = (await import("@michaelthielemann/kestrel-persistence-sqlite")).default;
    const authnMulti = (await import("@michaelthielemann/kestrel-authn-multi")).default;
    const authzRoles = (await import("@michaelthielemann/kestrel-authz-roles")).default;
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
          { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
          {
            use: "@michaelthielemann/kestrel-authz-roles",
            config: { roles: { admin: ["*"] }, rolelessPipelines: ["reset"], publicWrites: ["login", "setup"] },
          },
          { use: "@michaelthielemann/kestrel-mfa-totp", config: { secretKey: KEY } },
        ],
        triggers: [
          { http: "POST /login", pipeline: "login" },
          { http: "POST /login/second-factor", pipeline: "setup" },
          { http: "DELETE /users/:id/second-factor", pipeline: "reset" },
        ],
        http: null,
      },
      modules: {
        "@michaelthielemann/kestrel-persistence-sqlite": persistence,
        "@michaelthielemann/kestrel-authn-multi": authnMulti,
        "@michaelthielemann/kestrel-authz-roles": authzRoles,
        "@michaelthielemann/kestrel-mfa-totp": module,
      },
      pipelines: [
        definePipeline({ name: "login", steps: ["authn.login", "mfa.check"] }),
        definePipeline({ name: "setup", steps: ["mfa.startSetup"] }),
        definePipeline({ name: "reset", steps: ["authn.requireUser", "authn.endSessions", "mfa.reset"] }),
      ],
      logger: silentLogger,
    });
    const refused = await kestrel.run("login", {
      trigger: { kind: "http", name: "POST /login" },
      body: { username: "nobody", password: "whatever-it-is" },
    });
    expect(refused.status).toBe(401);
    await kestrel.stop();
  });

  async function bootWithLogin(steps: string[]): Promise<string[]> {
    const { boot: bootKestrel } = await import("@michaelthielemann/kestrel");
    const persistence = (await import("@michaelthielemann/kestrel-persistence-sqlite")).default;
    const authnMulti = (await import("@michaelthielemann/kestrel-authn-multi")).default;
    const warnings: string[] = [];
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
          { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
          { use: "@michaelthielemann/kestrel-mfa-totp", config: { secretKey: KEY } },
        ],
        triggers: [{ http: "POST /login", pipeline: "login" }],
        http: null,
      },
      modules: {
        "@michaelthielemann/kestrel-persistence-sqlite": persistence,
        "@michaelthielemann/kestrel-authn-multi": authnMulti,
        "@michaelthielemann/kestrel-mfa-totp": module,
      },
      pipelines: [definePipeline({ name: "login", steps })],
      logger: { ...silentLogger, warn: (message) => warnings.push(message) },
    });
    await kestrel.stop();
    return warnings.filter((message) => message.startsWith("mfa/totp:"));
  }

  it("stops boot with attach-failed for a pipeline that signs in without mfa.check right after authn.login", async () => {
    const failure = await bootWithLogin(["authn.login"]).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(KestrelBootError);
    expect(failure).toMatchObject({ code: "attach-failed", module: "mfa/totp" });
    expect(String(failure)).toContain(
      'mfa/totp: pipeline "login" runs authn.login without mfa.check right after it – a sign-in through it would open a session with the password alone; put mfa.check directly after authn.login',
    );
    await expect(bootWithLogin(["authn.login", "authn.loadIdentity", "mfa.check"])).rejects.toThrow(
      /runs authn\.login without mfa\.check right after it/,
    );
  });

  it("says nothing when mfa.check follows authn.login directly", async () => {
    expect(await bootWithLogin(["authn.login", "mfa.check"])).toEqual([]);
  });
});

describe("mfa/totp reset with sessions that cannot be ended", () => {
  async function findings(ends: boolean, steps: string[]) {
    const { boot: bootKestrel, defineModule } = await import("@michaelthielemann/kestrel");
    const persistence = (await import("@michaelthielemann/kestrel-persistence-sqlite")).default;
    const own = defineModule({
      name: "authn/own",
      provides: [AUTHN],
      requires: [],
      configSchema: z.object({}).strict(),
      setup: async () =>
        Object.assign(createAuthnFake("alice", "long-enough"), ends ? { endSessions: async () => ok() } : {}),
    });
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "persistence", config: { file: ":memory:" } },
          { use: "authn", config: {} },
          { use: "mfa", config: { secretKey: KEY } },
        ],
        triggers: [{ http: "POST /users/:id/own", pipeline: "ownPipeline" }],
        http: null,
      },
      modules: { persistence, authn: own, mfa: module },
      pipelines: [definePipeline({ name: "ownPipeline", steps })],
      logger: silentLogger,
    });
    await kestrel.stop();
    return kestrel.warnings.filter((warning) => "check" in warning && warning.check === "sessions-not-ended");
  }

  it("is named at the start for a pipeline that resets a factor with an authn module without endSessions", async () => {
    expect(await findings(false, ["mfa.reset"])).toMatchObject([
      {
        module: "mfa/totp",
        pipeline: "ownPipeline",
        message: expect.stringMatching(/"ownPipeline" runs mfa\.reset.*no endSessions.*stay open/) as unknown,
        hint: expect.stringContaining("endSessions") as unknown,
      },
    ]);
  });

  it("is not named when the module ends sessions or no pipeline resets a factor", async () => {
    expect(await findings(true, ["mfa.reset"])).toEqual([]);
    expect(await findings(false, ["mfa.listEnrolled"])).toEqual([]);
  });

  it("answers an error that says so and no enrollment code, and works when it is run again", async () => {
    const { authn, options } = await boot();
    let failing = true;
    const ended: string[] = [];
    Object.assign(authn, {
      endSessions: async (id: string) =>
        failing ? err(failure("TRANSIENT", "store is away")) : (ended.push(id), ok()),
    });
    const run = () =>
      runPipeline(
        definePipeline({ name: "resetSecondFactor", steps: ["mfa.reset"] }),
        { trigger: { kind: "cron", name: "test" }, params: { id: "someone" } },
        options,
      );
    const failed = await run();
    expect(failed).toMatchObject({ status: 503, code: "TRANSIENT" });
    expect(failed.error).toMatch(/second factor is reset.*may still be open.*store is away/);
    expect(JSON.stringify(failed)).not.toContain("enrollmentCode");
    failing = false;
    expect(await run()).toMatchObject({
      status: 200,
      result: { ok: true, enrollmentCode: expect.any(String) as unknown },
    });
    expect(ended).toEqual(["someone"]);
  });
});

describe("mfa/totp account names", () => {
  it("refuses an account name longer than 320 characters at setup", async () => {
    const { options } = await boot();
    expect(
      await runPipeline(setup, { body: { username: "x".repeat(321), password: "long-enough" } }, options),
    ).toMatchObject({ status: 400, code: "VALIDATION" });
  });
});

describe("mfa/totp one-time codes", () => {
  it("refuses a code of more than 64 characters at the check, as at the set-up, counting one outside the first 65536 once", async () => {
    const { options } = await boot("none");
    const credentials = { username: "alice", password: "long-enough" };
    const statuses = async (code: string) => [
      (await runPipeline(login, { body: { ...credentials, code } }, options)).status,
      (await runPipeline(setup, { body: { ...credentials, enrollmentCode: code } }, options)).status,
    ];
    expect(await statuses("\u{1F600}".repeat(64))).toEqual([200, 200]);
    expect(await statuses("1".repeat(65))).toEqual([400, 400]);
  });
});

describe("mfa/totp lockout at sign-in", () => {
  it("answers 429 with a retry time once ten wrong codes in a row locked the factor, even for the right code", async () => {
    const { options } = await boot();
    const started = await runPipeline(setup, { body: { username: "alice", password: "long-enough" } }, options);
    const { secret } = boundaryCast<{ secret: string }>(started.result, "json");
    const code = () => totp(base32Decode(secret), Math.floor(Date.now() / 30_000));
    expect(
      (await runPipeline(login, { body: { username: "alice", password: "long-enough", code: code() } }, options))
        .status,
    ).toBe(200);
    const wrong = code() === "000000" ? "111111" : "000000";
    for (let i = 0; i < 10; i++)
      expect(
        (await runPipeline(login, { body: { username: "alice", password: "long-enough", code: wrong } }, options))
          .status,
      ).toBe(401);
    const locked = await runPipeline(
      login,
      { body: { username: "alice", password: "long-enough", code: code() } },
      options,
    );
    expect(locked).toMatchObject({ status: 429, code: "RATE_LIMITED", retryable: true });
    expect(locked.headers).toBeUndefined();
  });
});

describe("mfa/totp recovery option", () => {
  const recovery = { username: "alice", passwordHash: hashPassword("a replacement password") };

  function depsWith(authn: unknown, db = createFakePersistence(), warnings: string[] = []): Deps {
    const providers = new Map<string, unknown>([
      [PERSISTENCE.name, db],
      [AUTHN.name, authn],
    ]);
    return {
      get: <T>(contract: Contract<T>): T => boundaryCast<T>(providers.get(contract.name), "host"),
      find: () => undefined,
      logger: { ...silentLogger, warn: (message) => void warnings.push(message) },
      root: process.cwd(),
      eventTriggers: [],
    };
  }

  it("takes { username, passwordHash }, keeps the hash secret and refuses anything else", () => {
    expect(configSchema.safeParse({ secretKey: KEY, recovery }).success).toBe(true);
    expect(configSchema.safeParse({ secretKey: KEY, recovery: { username: "alice" } }).success).toBe(false);
    expect(configSchema.safeParse({ secretKey: KEY, recovery: { ...recovery, userId: "u-1" } }).success).toBe(false);
    expect(
      configSchema.safeParse({ secretKey: KEY, recovery: { ...recovery, passwordHash: "the new password" } }).success,
    ).toBe(false);
    expect(configSchema.shape.recovery.unwrap().shape.passwordHash.description).toBe("secret");
  });

  it("finds the account through the accounts the authn module lists", async () => {
    const listed = [
      { id: "u-bob", username: "bob" },
      { id: "u-alice", username: "alice" },
    ];
    const authn = { ...createAuthnFake(), listUsers: async () => ok(listed) };
    const db = createFakePersistence();
    const warnings: string[] = [];
    await module.setup(configSchema.parse({ secretKey: KEY, recovery }), depsWith(authn, db, warnings));
    expect(warnings).toEqual([
      'mfa/totp: recovery found no second factor for account "alice"; it sets up a new one at its next sign-in',
    ]);
    expect(
      expectOk(await db.findMany<{ id: string; userId: string }>("mfa_factors", {})).items.map((row) => row.userId),
    ).toEqual(["u-alice"]);
  });

  it("stops the start when the authn module lists no accounts, or fails to", async () => {
    await expect(
      module.setup(configSchema.parse({ secretKey: KEY, recovery }), depsWith(createAuthnFake())),
    ).rejects.toThrow(
      "mfa/totp: recovery needs an authn@1 module that lists its accounts (listUsers), such as authn/multi",
    );
    const failing = { ...createAuthnFake(), listUsers: async () => err(failure("TRANSIENT", "the database is busy")) };
    await expect(module.setup(configSchema.parse({ secretKey: KEY, recovery }), depsWith(failing))).rejects.toThrow(
      "mfa/totp: setup failed: could not read the accounts: the database is busy",
    );
  });

  it("needs no account list without the option", async () => {
    await expect(
      module.setup(configSchema.parse({ secretKey: KEY }), depsWith(createAuthnFake())),
    ).resolves.toBeDefined();
  });
});

describe("mfa/totp refusal texts", () => {
  it("says that no valid session is present and what to do", async () => {
    const { options } = await boot();
    const result = await runPipeline(
      definePipeline({ name: "bare", steps: ["mfa.check"] }),
      {},
      { modules: options.modules },
    );
    expect(result).toMatchObject({ status: 401, error: "authn: not authenticated, no valid session; sign in again" });
  });

  it("names the value that is no base32", () => {
    expect(() => base32Decode("0189")).toThrow("mfa/totp: stored secret is not base32 (A-Z, 2-7)");
  });
});
