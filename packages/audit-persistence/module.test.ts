import { describe, expect, it } from "vitest";
import { PERSISTENCE, type Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { withEventIdentity } from "@michaelthielemann/kestrel-contracts/helpers/events.envelope";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { AttachContext, Deps, Introspection, ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import type { Manifest, RunEndEvent, RunObserver } from "@michaelthielemann/kestrel";
import { isStepFactory } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err } from "@michaelthielemann/kestrel/result";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { COLLECTION, createAuditPersistence, type Audit } from "./impl.ts";
import module from "./module.ts";

function makeDeps(db: ReturnType<typeof createFakePersistence>): Deps {
  const providers = new Map<string, unknown>([[PERSISTENCE.name, db]]);
  return {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

async function boot(
  config: Record<string, unknown> = {},
): Promise<{ instance: Audit; db: ReturnType<typeof createFakePersistence> }> {
  const db = createFakePersistence();
  const instance = boundaryCast<Audit>(await module.setup(module.configSchema.parse(config), makeDeps(db)), "host");
  return { instance, db };
}

const USER = "3f1c8a52-7d0e-4b6a-9c41-2e5f0a8b6d17";

const EMPTY_MANIFEST: Manifest = {
  core: { version: "0.0.0" },
  contracts: [],
  modules: [],
  steps: [],
  pipelines: [],
  triggers: { http: [], events: [], crons: [] },
  warnings: [],
};

const recordPipeline = definePipeline({ name: "record", steps: ["audit.record"] });
const recordActorPipeline = definePipeline({ name: "recordActor", steps: ["audit.recordActor"] });
const anonymizePipeline = definePipeline({ name: "anonymize", steps: ["audit.anonymize"] });
const prunePipeline = definePipeline({ name: "prune", steps: ["audit.prune"] });

describe("audit/persistence module steps via runPipeline", () => {
  it("record persists an entry built from the event envelope", async () => {
    const { instance, db } = await boot();
    const res = await runPipeline(
      recordPipeline,
      { body: { eventId: "e1", event: "auth.loggedIn", at: 1, identity: { id: "u1", claims: {} }, params: {} } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    expect(expectOk(await db.count(COLLECTION, { event: "auth.loggedIn", identityId: "u1" }))).toBe(1);
  });

  it("record accepts an anonymous event with no identity", async () => {
    const { instance, db } = await boot();
    const res = await runPipeline(
      recordPipeline,
      { body: { eventId: null, event: "auth.loggedOut", at: 2, identity: null, params: {} } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    expect(expectOk(await db.count(COLLECTION, { event: "auth.loggedOut", identityId: null }))).toBe(1);
  });

  it("anonymize strips the user the event payload names and is repeatable", async () => {
    const { instance, db } = await boot();
    await runPipeline(
      recordPipeline,
      { body: { eventId: "e1", event: "auth.loggedIn", at: 1, identity: { id: USER, claims: {} }, params: {} } },
      { modules: [{ module, instance }] },
    );

    const first = await runPipeline(
      anonymizePipeline,
      { payload: { id: USER, event: "user.deleted", at: 2, identity: null, params: { id: USER } } },
      { modules: [{ module, instance }] },
    );
    expect(first.status).toBe(200);
    expect(first.result).toEqual({ entries: 1 });
    expect(expectOk(await db.count(COLLECTION, { identityId: USER }))).toBe(0);

    const again = await runPipeline(anonymizePipeline, { params: { id: USER } }, { modules: [{ module, instance }] });
    expect(again.result).toEqual({ entries: 0 });
  });

  it("anonymize drops the deleted user's login name that the user.deleted event carries in result.username", async () => {
    const { instance, db } = await boot();
    const signIn = { pipeline: "login", step: "authn.login", code: "UNAUTHENTICATED" };
    expectOk(
      await instance.record({
        eventId: null,
        event: "auth.failed",
        at: 1,
        identityId: null,
        params: { ...signIn, username: "nora" },
      }),
    );
    const payload = {
      id: USER,
      event: "user.deleted",
      at: 2,
      identity: null,
      params: { id: USER },
      result: { ok: true, username: "nora", reassignTo: null },
    };

    const fromRoute = await runPipeline(
      anonymizePipeline,
      { params: { id: USER }, payload, body: payload },
      { modules: [{ module, instance }] },
    );
    expect(fromRoute.result).toEqual({ entries: 0 });
    expect(
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { at: 1 }))?.params
        .username,
    ).toBe("nora");

    const fromEvent = await runPipeline(
      anonymizePipeline,
      { trigger: { kind: "event", name: "user.deleted" }, payload },
      { modules: [{ module, instance }] },
    );
    expect(fromEvent.result).toEqual({ entries: 1 });
    expect(
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { at: 1 }))?.params,
    ).toEqual(signIn);
  });

  it("anonymize answers 400 without a user id", async () => {
    const { instance } = await boot();
    const res = await runPipeline(anonymizePipeline, {}, { modules: [{ module, instance }] });
    expect(res).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("anonymize refuses an id that is not a UUID and leaves the entries alone", async () => {
    const { instance, db } = await boot();
    await runPipeline(
      recordPipeline,
      { body: { eventId: "e1", event: "auth.failed", at: 1, identity: null, params: { username: "login" } } },
      { modules: [{ module, instance }] },
    );
    await runPipeline(
      recordPipeline,
      { body: { eventId: "e2", event: "auth.loggedIn", at: 2, identity: { id: "u1", claims: {} }, params: {} } },
      { modules: [{ module, instance }] },
    );

    for (const id of ["login", "authn.login", "u1", ""]) {
      const res = await runPipeline(anonymizePipeline, { params: { id } }, { modules: [{ module, instance }] });
      expect(res).toMatchObject({ status: 400, code: "VALIDATION" });
    }
    expect(expectOk(await db.count(COLLECTION, { identityId: "u1" }))).toBe(1);
    expect(
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { eventId: "e1" }))?.params,
    ).toEqual({ username: "login" });
  });

  it("prune removes what retentionDays no longer covers", async () => {
    const { instance, db } = await boot({ retentionDays: 30 });
    await runPipeline(
      recordPipeline,
      { body: { eventId: "old", event: "auth.loggedIn", at: 1, identity: null, params: {} } },
      { modules: [{ module, instance }] },
    );
    await runPipeline(
      recordPipeline,
      { body: { eventId: "new", event: "auth.loggedIn", at: Date.now(), identity: null, params: {} } },
      { modules: [{ module, instance }] },
    );

    const pruned = await runPipeline(prunePipeline, {}, { modules: [{ module, instance }] });
    expect(pruned.status).toBe(200);
    expect(pruned.result).toEqual({ removed: 1 });
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(1);
  });

  it("keeps entries for 90 days when retentionDays is not configured", async () => {
    const { instance, db } = await boot();
    const day = 24 * 60 * 60 * 1000;
    for (const [eventId, age] of [
      ["inside", 89],
      ["outside", 91],
    ] as const) {
      await runPipeline(
        recordPipeline,
        { body: { eventId, event: "auth.loggedIn", at: Date.now() - age * day, identity: null, params: {} } },
        { modules: [{ module, instance }] },
      );
    }
    const pruned = await runPipeline(prunePipeline, {}, { modules: [{ module, instance }] });
    expect(pruned.status).toBe(200);
    expect(pruned.result).toEqual({ removed: 1 });
    expect(expectOk(await db.findOne<{ id: string; eventId: string }>(COLLECTION, {}))?.eventId).toBe("inside");
  });
});

describe("audit/persistence security events", () => {
  function attached(db: ReturnType<typeof createFakePersistence>, instance: Audit) {
    let observer: RunObserver | undefined;
    const kestrel: Introspection = {
      describe: () => EMPTY_MANIFEST,
      observe: (o) => {
        observer = o;
        return () => {
          observer = undefined;
        };
      },
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
    };
    const detach = module.attach?.(instance, kestrel);
    const end = (event: Partial<RunEndEvent>) =>
      observer?.runEnd?.({
        runId: "r",
        pipeline: "login",
        trigger: { kind: "http", name: "POST /login" },
        at: 1_000,
        ms: 1,
        status: 200,
        outcome: "ok",
        ...event,
      });
    const entries = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return expectOk(await db.findMany<Record<string, unknown> & { id: string }>(COLLECTION, {})).items;
    };
    return { end, entries, detach };
  }

  it("records a failed login with its time, username and client address, and never a password", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attached(db, instance);
    end({
      status: 401,
      outcome: "fail",
      code: "UNAUTHENTICATED",
      step: "authn.login",
      ip: "198.51.100.4",
      details: { username: "mallory" },
    });
    const [entry] = await entries();
    expect(entry).toMatchObject({
      event: "auth.failed",
      at: 1_000,
      ip: "198.51.100.4",
      identityId: null,
      params: { pipeline: "login", step: "authn.login", code: "UNAUTHENTICATED", username: "mallory" },
    });
    expect(JSON.stringify(entry)).not.toMatch(/password/i);
  });

  it("records 403 and 429 answers as structured entries with the client address and the pipeline", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attached(db, instance);
    end({
      pipeline: "createUser",
      trigger: { kind: "http", name: "POST /users" },
      status: 403,
      outcome: "fail",
      code: "FORBIDDEN",
      step: "authz.require:users.manage",
      ip: "198.51.100.5",
      identityId: "u2",
    });
    end({
      pipeline: "login",
      status: 429,
      outcome: "fail",
      code: "RATE_LIMITED",
      step: "ratelimit.check:login",
      ip: "198.51.100.6",
    });
    const found = await entries();
    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "access.denied",
          ip: "198.51.100.5",
          identityId: "u2",
          params: { pipeline: "createUser", step: "authz.require:users.manage", code: "FORBIDDEN" },
        }),
        expect.objectContaining({
          event: "access.rateLimited",
          ip: "198.51.100.6",
          params: { pipeline: "login", step: "ratelimit.check:login", code: "RATE_LIMITED" },
        }),
      ]),
    );
  });

  it("records a burst of rate-limited answers from one address once a minute, and ignores other runs", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attached(db, instance);
    for (let i = 0; i < 50; i++)
      end({
        status: 429,
        outcome: "fail",
        code: "RATE_LIMITED",
        step: "ratelimit.check:login",
        ip: "198.51.100.7",
        at: 1_000 + i,
      });
    end({ status: 200 });
    end({ status: 401, outcome: "fail", code: "UNAUTHENTICATED", step: "authn.requireUser", pipeline: "me" });
    end({ status: 403, outcome: "fail", code: "FORBIDDEN", trigger: { kind: "cron", name: "* * * * *" } });
    expect(await entries()).toHaveLength(1);
  });

  it("records nothing once detached", async () => {
    const { instance, db } = await boot();
    const { end, entries, detach } = attached(db, instance);
    if (typeof detach === "function") detach();
    end({ status: 403, outcome: "fail", code: "FORBIDDEN" });
    expect(await entries()).toHaveLength(0);
  });
});

describe("audit/persistence security entries stay small", () => {
  function attach(db: ReturnType<typeof createFakePersistence>, instance: Audit) {
    let observer: RunObserver | undefined;
    const kestrel: Introspection = {
      describe: () => EMPTY_MANIFEST,
      observe: (o) => {
        observer = o;
        return () => {
          observer = undefined;
        };
      },
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
    };
    module.attach?.(instance, kestrel);
    const end = (event: Partial<RunEndEvent>) =>
      observer?.runEnd?.({
        runId: "r",
        pipeline: "login",
        trigger: { kind: "http", name: "POST /login" },
        at: 1_000,
        ms: 1,
        status: 200,
        outcome: "ok",
        ...event,
      });
    const entries = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return expectOk(
        await db.findMany<Record<string, unknown> & { id: string; params: Record<string, string> }>(COLLECTION, {}),
      ).items;
    };
    return { end, entries };
  }

  it("keeps at most 256 characters of a tried username and no control characters", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attach(db, instance);
    end({
      status: 401,
      outcome: "fail",
      code: "UNAUTHENTICATED",
      step: "authn.login",
      ip: "198.51.100.4",
      details: { username: `evil\nuser\r\n${"x".repeat(1000)}` },
    });
    const [entry] = await entries();
    const username = entry?.params.username ?? "";
    expect(username.length).toBeLessThanOrEqual(256);
    expect([...username].some((char) => (char.codePointAt(0) ?? 0) < 0x20)).toBe(false);
    expect(username.startsWith("evil user")).toBe(true);
    expect(username.includes("  ")).toBe(true);
  });

  it("records a burst of 403 answers of one caller once a minute, with how many it left out", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attach(db, instance);
    const denied = {
      pipeline: "listUsers",
      trigger: { kind: "http" as const, name: "GET /users" },
      status: 403,
      outcome: "fail" as const,
      code: "FORBIDDEN",
      step: "authz.requireRole",
      ip: "198.51.100.5",
      identityId: "u9",
    };
    for (let i = 0; i < 500; i++) end({ ...denied, at: 1_000 + i });
    end({ ...denied, at: 70_000 });
    const found = (await entries()).filter((row) => row.event === "access.denied");
    expect(found).toHaveLength(2);
    expect(found[1]?.params.suppressed).toBe("499");
  });

  it("counts a failed second-factor check as a failed sign-in by default", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attach(db, instance);
    end({
      status: 401,
      outcome: "fail",
      code: "UNAUTHENTICATED",
      step: "mfa.check",
      ip: "198.51.100.6",
      details: { username: "alice" },
    });
    expect((await entries())[0]).toMatchObject({
      event: "auth.failed",
      params: { step: "mfa.check", username: "alice" },
    });
  });

  it("records the request for a second factor or an enrollment code as auth.secondFactorRequested, not as a failed sign-in", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attach(db, instance);
    end({
      status: 401,
      outcome: "fail",
      code: "SECOND_FACTOR_REQUIRED",
      step: "mfa.check",
      ip: "198.51.100.6",
      identityId: "u1",
      details: { username: "alice" },
    });
    end({
      status: 401,
      outcome: "fail",
      code: "SECOND_FACTOR_SETUP_REQUIRED",
      step: "mfa.check",
      ip: "198.51.100.6",
      identityId: "u2",
      details: { username: "bob" },
    });
    end({
      pipeline: "setupSecondFactor",
      status: 403,
      outcome: "fail",
      code: "ENROLLMENT_CODE_REQUIRED",
      step: "mfa.startSetup",
      ip: "198.51.100.6",
      details: { enrollmentCodeGiven: false },
    });
    const found = await entries();
    expect(found.map((row) => row.event)).toEqual([
      "auth.secondFactorRequested",
      "auth.secondFactorRequested",
      "auth.secondFactorRequested",
    ]);
    expect(found[0]).toMatchObject({
      ip: "198.51.100.6",
      identityId: "u1",
      params: { pipeline: "login", step: "mfa.check", code: "SECOND_FACTOR_REQUIRED", username: "alice" },
    });
    expect(found[1]).toMatchObject({
      identityId: "u2",
      params: { code: "SECOND_FACTOR_SETUP_REQUIRED", username: "bob" },
    });
    expect(found[2]).toMatchObject({
      params: { pipeline: "setupSecondFactor", step: "mfa.startSetup", code: "ENROLLMENT_CODE_REQUIRED" },
    });
  });

  it("leaves the attempted username out of auth.failed and auth.secondFactorRequested with recordAttemptedUsername false", async () => {
    const { instance, db } = await boot({ recordAttemptedUsername: false });
    const { end, entries } = attach(db, instance);
    end({
      status: 401,
      outcome: "fail",
      code: "UNAUTHENTICATED",
      step: "authn.login",
      ip: "198.51.100.4",
      details: { username: "mallory" },
    });
    end({
      status: 401,
      outcome: "fail",
      code: "SECOND_FACTOR_REQUIRED",
      step: "mfa.check",
      ip: "198.51.100.6",
      identityId: "u1",
      details: { username: "alice" },
    });
    const found = await entries();
    expect(found.map((row) => row.event)).toEqual(["auth.failed", "auth.secondFactorRequested"]);
    expect(found[0]).toMatchObject({
      at: 1_000,
      ip: "198.51.100.4",
      params: { pipeline: "login", step: "authn.login", code: "UNAUTHENTICATED" },
    });
    expect(found[1]).toMatchObject({
      identityId: "u1",
      params: { pipeline: "login", step: "mfa.check", code: "SECOND_FACTOR_REQUIRED" },
    });
    for (const row of found) expect(row.params).not.toHaveProperty("username");
  });

  it("counts a wrong enrollment code as a failed sign-in", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attach(db, instance);
    end({
      pipeline: "setupSecondFactor",
      status: 403,
      outcome: "fail",
      code: "ENROLLMENT_CODE_REQUIRED",
      step: "mfa.startSetup",
      details: { enrollmentCodeGiven: true },
    });
    end({
      pipeline: "setupSecondFactor",
      status: 403,
      outcome: "fail",
      code: "ENROLLMENT_CODE_REQUIRED",
      step: "mfa.startSetup",
    });
    expect((await entries()).map((row) => row.event)).toEqual(["auth.failed", "auth.failed"]);
  });

  it("records a prompt code from a step outside failedSteps as no sign-in entry", async () => {
    const { instance, db } = await boot();
    const { end, entries } = attach(db, instance);
    end({ status: 401, outcome: "fail", code: "SECOND_FACTOR_REQUIRED", step: "custom.check" });
    expect(await entries()).toHaveLength(0);
  });
});

describe("audit/persistence entries from events", () => {
  it("keeps the client address and the id the event is about", async () => {
    const { instance, db } = await boot();
    await runPipeline(
      recordPipeline,
      {
        body: {
          eventId: "e9",
          event: "user.created",
          at: 5,
          identity: { id: "admin", claims: {} },
          params: {},
          id: "u9",
          ip: "192.0.2.1",
        },
      },
      { modules: [{ module, instance }] },
    );
    const [entry] = expectOk(await db.findMany<Record<string, unknown> & { id: string }>(COLLECTION, {})).items;
    expect(entry).toMatchObject({ event: "user.created", identityId: "admin", ip: "192.0.2.1", params: { id: "u9" } });
  });
});

describe("audit/persistence recordActor", () => {
  it("keeps the event, its time, the caller and the address but neither the params nor the id", async () => {
    const { instance, db } = await boot();
    const envelope = {
      eventId: "e7",
      event: "user.auditAnonymizeRetried",
      at: 7,
      identity: { id: "admin", claims: {} },
      params: { id: "u7" },
      id: "u7",
      ip: "192.0.2.7",
    };
    const res = await runPipeline(recordActorPipeline, { body: envelope }, { modules: [{ module, instance }] });
    expect(res.status).toBe(200);
    const [entry] = expectOk(await db.findMany<Record<string, unknown> & { id: string }>(COLLECTION, {})).items;
    expect(entry).toMatchObject({
      eventId: "e7",
      event: "user.auditAnonymizeRetried",
      at: 7,
      identityId: "admin",
      ip: "192.0.2.7",
      params: {},
    });
    expect(JSON.stringify(entry)).not.toContain("u7");
  });
});

function capturingLogger(): Logger & { lines: { message: string; data: Record<string, unknown> }[] } {
  const lines: { message: string; data: Record<string, unknown> }[] = [];
  return {
    lines,
    step() {},
    info(message, data = {}) {
      lines.push({ message, data });
    },
    warn() {},
    error() {},
  };
}

async function bootLogged(config: Record<string, unknown> = {}) {
  const db = createFakePersistence();
  const logger = capturingLogger();
  const instance = boundaryCast<Audit>(
    await module.setup(module.configSchema.parse(config), { ...makeDeps(db), logger }),
    "host",
  );
  return { instance, db, logger };
}

describe("audit/persistence log lines", () => {
  function attachTo(instance: Audit) {
    let observer: RunObserver | undefined;
    const kestrel: Introspection = {
      describe: () => EMPTY_MANIFEST,
      observe: (o) => {
        observer = o;
        return () => {
          observer = undefined;
        };
      },
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
    };
    module.attach?.(instance, kestrel);
    return (event: Partial<RunEndEvent>) =>
      observer?.runEnd?.({
        runId: "r",
        pipeline: "login",
        trigger: { kind: "http", name: "POST /login" },
        at: 1_000,
        ms: 1,
        status: 200,
        outcome: "ok",
        ...event,
      });
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const auditLines = (logger: ReturnType<typeof capturingLogger>) =>
    logger.lines.filter((line) => line.message === "audit").map((line) => line.data);

  it("writes a line with category, event, time, ids and address for a failed sign-in, without the attempted username", async () => {
    const { instance, logger } = await bootLogged();
    const end = attachTo(instance);
    end({
      status: 401,
      outcome: "fail",
      code: "UNAUTHENTICATED",
      step: "authn.login",
      ip: "198.51.100.4",
      details: { username: "mallory" },
    });
    await settle();
    expect(auditLines(logger)).toEqual([
      {
        category: "security",
        event: "auth.failed",
        at: 1_000,
        identityId: null,
        ip: "198.51.100.4",
        params: { pipeline: "login", step: "authn.login", code: "UNAUTHENTICATED" },
      },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain("mallory");
  });

  it("writes a line for an access.denied entry", async () => {
    const { instance, logger } = await bootLogged();
    const end = attachTo(instance);
    end({
      pipeline: "createUser",
      trigger: { kind: "http", name: "POST /users" },
      status: 403,
      outcome: "fail",
      code: "FORBIDDEN",
      step: "authz.require:users.manage",
      ip: "198.51.100.5",
      identityId: "u2",
    });
    await settle();
    expect(auditLines(logger)).toEqual([
      {
        category: "security",
        event: "access.denied",
        at: 1_000,
        identityId: "u2",
        ip: "198.51.100.5",
        params: { pipeline: "createUser", step: "authz.require:users.manage", code: "FORBIDDEN" },
      },
    ]);
  });

  it("writes one line per recorded event and none for a redelivery with the same eventId", async () => {
    const { instance, db, logger } = await bootLogged();
    const envelope = {
      eventId: "e1",
      event: "user.created",
      at: 5,
      identity: { id: "admin", claims: {} },
      params: {},
      id: "u9",
      ip: "192.0.2.1",
    };
    expect((await runPipeline(recordPipeline, { body: envelope }, { modules: [{ module, instance }] })).status).toBe(
      200,
    );
    expect((await runPipeline(recordPipeline, { body: envelope }, { modules: [{ module, instance }] })).status).toBe(
      200,
    );
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(1);
    expect(auditLines(logger)).toEqual([
      {
        category: "security",
        event: "user.created",
        at: 5,
        eventId: "e1",
        identityId: "admin",
        ip: "192.0.2.1",
        params: { id: "u9" },
      },
    ]);
  });

  it("writes the line of recordActor without params", async () => {
    const { instance, logger } = await bootLogged();
    const envelope = {
      eventId: "e7",
      event: "user.auditAnonymizeRetried",
      at: 7,
      identity: { id: "admin", claims: {} },
      params: { id: "u7" },
      id: "u7",
      ip: "192.0.2.7",
    };
    await runPipeline(recordActorPipeline, { body: envelope }, { modules: [{ module, instance }] });
    expect(auditLines(logger)).toEqual([
      {
        category: "security",
        event: "user.auditAnonymizeRetried",
        at: 7,
        eventId: "e7",
        identityId: "admin",
        ip: "192.0.2.7",
      },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain("u7");
  });

  it("names sign-in, access and account entries security and every other event change", async () => {
    const { instance, logger } = await bootLogged();
    const envelope = (eventId: string, event: string) => ({
      eventId,
      event,
      at: 9,
      identity: { id: "admin", claims: {} },
      params: {},
    });
    for (const [eventId, event] of [
      ["c1", "auth.loggedIn"],
      ["c2", "user.updated"],
      ["c3", "page.deleted"],
      ["c4", "settings.updated"],
      ["c5", "migrations.applied"],
      ["c6", "authority.changed"],
    ] as const) {
      await runPipeline(recordPipeline, { body: envelope(eventId, event) }, { modules: [{ module, instance }] });
    }
    expect(auditLines(logger).map((line) => [line.event, line.category])).toEqual([
      ["auth.loggedIn", "security"],
      ["user.updated", "security"],
      ["page.deleted", "change"],
      ["settings.updated", "change"],
      ["migrations.applied", "change"],
      ["authority.changed", "change"],
    ]);
  });

  it("takes the category recordAs names, whatever the event is called", async () => {
    const { instance, db, logger } = await bootLogged();
    const asChange = definePipeline({ name: "asChange", steps: ["audit.recordAs:change"] });
    const asSecurity = definePipeline({ name: "asSecurity", steps: ["audit.recordAs:security"] });
    await runPipeline(
      asChange,
      { body: { eventId: "r1", event: "user.purged", at: 1, identity: null, params: {}, id: "u1" } },
      { modules: [{ module, instance }] },
    );
    await runPipeline(
      asSecurity,
      { body: { eventId: "r2", event: "page.deleted", at: 2, identity: null, params: {} } },
      { modules: [{ module, instance }] },
    );
    expect(auditLines(logger).map((line) => [line.event, line.category])).toEqual([
      ["user.purged", "change"],
      ["page.deleted", "security"],
    ]);
    expect(
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { eventId: "r1" }))?.params,
    ).toEqual({ id: "u1" });
  });

  it("refuses a category recordAs does not know at boot", () => {
    const steps = module.steps?.(boundaryCast<Audit & { logger: Logger }>({ logger: silentLogger }, "host"));
    const factory = steps?.recordAs;
    expect(isStepFactory(factory)).toBe(true);
    if (!isStepFactory(factory)) return;
    expect(() => factory("audit")).toThrow(/security.*change/);
  });

  it("names the run, the request and the cause when a security entry was not stored, and nobody", async () => {
    const { instance, db, logger } = await bootLogged({ recordAttemptedUsername: true });
    const errors: { message: string; data: Record<string, unknown> | undefined }[] = [];
    logger.error = (message, data) => void errors.push({ message, data });
    const end = attachTo(instance);
    const denied = {
      status: 401,
      outcome: "fail" as const,
      code: "UNAUTHENTICATED",
      step: "authn.login",
      ip: "198.51.100.4",
      identityId: "u2",
      details: { username: "mallory" },
    };
    db.failNext("TRANSIENT");
    end({ ...denied, requestId: "req-7" });
    await settle();
    db.failNext("TRANSIENT");
    end({ ...denied, runId: "r2", ip: "198.51.100.5" });
    await settle();
    const message = "audit/persistence: the security entry auth.failed was not recorded";
    const known = { event: "auth.failed", error: expect.any(String) as unknown, code: "TRANSIENT" };
    expect(errors).toEqual([
      { message, data: { ...known, runId: "r", requestId: "req-7" } },
      { message, data: { ...known, runId: "r2" } },
    ]);
    expect(JSON.stringify(errors)).not.toMatch(/mallory|u2|198\.51/);
  });

  it("writes the same line when the store throws instead of answering, and rejects nothing", async () => {
    const db = createFakePersistence();
    const errors: { message: string; data: Record<string, unknown> | undefined }[] = [];
    const logger: Logger = { ...silentLogger, error: (message, data) => void errors.push({ message, data }) };
    const full = { ...db, createOne: () => Promise.reject(new Error("database or disk is full")) };
    const deps: Deps = { ...makeDeps(db), get: () => boundaryCast<never>(full, "host"), logger };
    const instance = boundaryCast<Audit>(await module.setup(module.configSchema.parse({}), deps), "host");
    attachTo(instance)({
      status: 401,
      outcome: "fail",
      code: "UNAUTHENTICATED",
      step: "authn.login",
      ip: "198.51.100.4",
      requestId: "req-7",
    });
    await settle();
    expect(errors).toEqual([
      {
        message: "audit/persistence: the security entry auth.failed was not recorded",
        data: {
          event: "auth.failed",
          runId: "r",
          requestId: "req-7",
          error: "database or disk is full",
          stack: expect.any(String) as unknown,
        },
      },
    ]);
  });

  it("writes no line when the entry was not stored", async () => {
    const { instance, db, logger } = await bootLogged();
    db.failNext("TRANSIENT");
    const res = await runPipeline(
      recordPipeline,
      { body: { eventId: "e2", event: "user.created", at: 5, identity: null, params: {} } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(503);
    expect(auditLines(logger)).toEqual([]);
  });
});

describe("audit/persistence params from the envelope", () => {
  it("keeps the ids of an event about several objects as a JSON array", async () => {
    const { instance, db } = await boot();
    await runPipeline(
      recordPipeline,
      {
        body: {
          eventId: "e3",
          event: "media.trashed",
          at: 3,
          identity: { id: "editor", claims: {} },
          params: {},
          id: null,
          ids: ["m1", "m2"],
        },
      },
      { modules: [{ module, instance }] },
    );
    const [entry] = expectOk(await db.findMany<Record<string, unknown> & { id: string }>(COLLECTION, {})).items;
    expect(entry).toMatchObject({ event: "media.trashed", params: { ids: '["m1","m2"]' } });
  });

  it("keeps only the sorted roles of a result and nothing else of it", async () => {
    const { instance, db } = await boot();
    const result = { id: "u4", username: "nora", roles: ["editor", "admin"], active: true };
    await runPipeline(
      recordPipeline,
      {
        body: {
          eventId: "e4",
          event: "user.updated",
          at: 4,
          identity: { id: "admin", claims: {} },
          params: { id: "u4" },
          id: "u4",
          result,
        },
      },
      { modules: [{ module, instance }] },
    );
    const [entry] = expectOk(await db.findMany<Record<string, unknown> & { id: string }>(COLLECTION, {})).items;
    expect(entry?.params).toEqual({ id: "u4", roles: '["admin","editor"]' });
    expect(JSON.stringify(entry)).not.toContain("nora");
  });
});

describe("audit/persistence list", () => {
  const listPipeline = definePipeline({ name: "list", steps: ["audit.list"] });
  type Listed = {
    items: {
      id: string;
      event: string;
      at: number;
      identityId: string | null;
      ip: string | null;
      params: Record<string, string>;
    }[];
    total: number;
  };

  async function seeded() {
    const { instance, db } = await boot();
    const rows = [
      { eventId: null, event: "auth.loggedIn", at: 1_000, identityId: "u1", ip: "192.0.2.1", params: {} },
      {
        eventId: null,
        event: "auth.failed",
        at: 2_000,
        identityId: null,
        ip: "192.0.2.2",
        params: { pipeline: "login", step: "authn.login", code: "UNAUTHENTICATED" },
      },
      {
        eventId: null,
        event: "user.updated",
        at: 3_000,
        identityId: "u1",
        ip: "192.0.2.1",
        params: { id: "u2", roles: '["editor"]' },
      },
      { eventId: null, event: "auth.loggedIn", at: 4_000, identityId: "u2", ip: "192.0.2.3", params: {} },
    ];
    for (const row of rows) expectOk(await instance.record(row));
    const list = async (query: Record<string, unknown>) =>
      runPipeline(listPipeline, { payload: query }, { modules: [{ module, instance }] });
    return { list, db };
  }

  it("lists every entry newest first with its total", async () => {
    const { list } = await seeded();
    const res = await list({});
    expect(res.status).toBe(200);
    const page = boundaryCast<Listed>(res.result, "json");
    expect(page.total).toBe(4);
    expect(page.items.map((item) => item.at)).toEqual([4_000, 3_000, 2_000, 1_000]);
    expect(page.items[1]).toMatchObject({
      event: "user.updated",
      identityId: "u1",
      ip: "192.0.2.1",
      params: { id: "u2", roles: '["editor"]' },
    });
    expect(typeof page.items[0]?.id).toBe("string");
  });

  it("filters by event, identity and time span, the bounds included", async () => {
    const { list } = await seeded();
    const byEvent = boundaryCast<Listed>((await list({ event: "auth.loggedIn" })).result, "json");
    expect(byEvent.items.map((item) => item.at)).toEqual([4_000, 1_000]);
    const byIdentity = boundaryCast<Listed>((await list({ identityId: "u1" })).result, "json");
    expect(byIdentity.items.map((item) => item.at)).toEqual([3_000, 1_000]);
    const bySpan = boundaryCast<Listed>((await list({ from: "2000", to: "3000" })).result, "json");
    expect(bySpan.items.map((item) => item.at)).toEqual([3_000, 2_000]);
    const combined = boundaryCast<Listed>(
      (await list({ event: "auth.loggedIn", identityId: "u2", from: 1_500 })).result,
      "json",
    );
    expect(combined).toMatchObject({ total: 1, items: [{ at: 4_000 }] });
    const pagedSpan = boundaryCast<Listed>(
      (await list({ from: 1_000, to: 3_000, limit: 1, offset: 1 })).result,
      "json",
    );
    expect(pagedSpan).toMatchObject({ total: 3, items: [{ at: 2_000 }] });
  });

  it("pages with limit and offset and counts every match", async () => {
    const { list } = await seeded();
    const page = boundaryCast<Listed>((await list({ limit: "2", offset: "1" })).result, "json");
    expect(page.total).toBe(4);
    expect(page.items.map((item) => item.at)).toEqual([3_000, 2_000]);
  });

  it("returns no entry outside the span when one is written while the page is read", async () => {
    const db = createFakePersistence();
    let writeLater = true;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (prop !== "count") return value;
        return async (collection: string, filter: Filter) => {
          const counted = await target.count(collection, filter);
          if (writeLater) {
            writeLater = false;
            expectOk(
              await target.createOne(COLLECTION, {
                eventId: null,
                event: "auth.loggedIn",
                at: 9_000,
                identityId: null,
                ip: null,
                params: {},
              }),
            );
          }
          return counted;
        };
      },
    });
    const audit = await createAuditPersistence(racing);
    for (const at of [1_000, 2_000, 3_000, 4_000])
      expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at, identityId: null, params: {} }));
    const page = expectOk(await audit.list({ from: 1_500, to: 3_500, limit: 10, offset: 0 }));
    expect(page.items.map((item) => item.at)).toEqual([3_000, 2_000]);
    expect(page.total).toBe(2);
  });

  it("returns 50 entries when no limit is given", async () => {
    const { instance } = await boot();
    for (let i = 0; i < 60; i++)
      expectOk(await instance.record({ eventId: null, event: "auth.loggedIn", at: i, identityId: null, params: {} }));
    const res = await runPipeline(listPipeline, { payload: {} }, { modules: [{ module, instance }] });
    const page = boundaryCast<Listed>(res.result, "json");
    expect(page.items).toHaveLength(50);
    expect(page.total).toBe(60);
  });

  it("answers 400 for a limit, offset or time bound that is no whole number in range", async () => {
    const { list } = await seeded();
    for (const query of [
      { limit: "0" },
      { limit: "201" },
      { limit: "x" },
      { offset: "-1" },
      { offset: "1.5" },
      { from: "yesterday" },
      { to: "" },
      { from: "3000", to: "2000" },
      { event: ["a", "b"] },
    ])
      expect(await list(query)).toMatchObject({ status: 400, code: "VALIDATION" });
  });
});

describe("audit/persistence retention warning", () => {
  const day = 24 * 60 * 60 * 1000;

  const prunePipeline: Manifest["pipelines"][number] = {
    name: "pruneAudit",
    steps: [
      {
        spec: "audit.prune",
        name: "audit.prune",
        module: "audit/persistence",
        description: { summary: "", reads: [], writes: [] },
      },
    ],
  };

  async function warned(
    config: Record<string, unknown>,
    ages: number[],
    pipelines: Manifest["pipelines"] = [prunePipeline],
  ) {
    const db = createFakePersistence();
    const seeded = await createAuditPersistence(db);
    for (const [index, age] of ages.entries())
      expectOk(
        await seeded.record({
          eventId: `e${index}`,
          event: "auth.loggedIn",
          at: Date.now() - age * day,
          identityId: null,
          params: {},
        }),
      );
    const reported: ModuleWarningInput[] = [];
    const instance = await module.setup(module.configSchema.parse(config), makeDeps(db));
    const kestrel: AttachContext = {
      describe: () => ({ ...EMPTY_MANIFEST, pipelines }),
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
      warn: (warning) => {
        reported.push(warning);
      },
    };
    const detach = module.attach?.(instance, kestrel);
    if (typeof detach === "function") detach();
    return reported;
  }

  it("warns with the count when retentionDays is not set and entries older than the default exist, also without security events", async () => {
    for (const config of [{}, { securityEvents: false }]) {
      const reported = await warned(config, [10, 91, 400]);
      expect(reported.map((warning) => warning.check)).toEqual(["retention"]);
      expect(reported[0]?.message).toContain("2 audit entries are older");
      expect(reported[0]?.message).toMatch(/audit\.prune removes them at its next run$/);
      expect(reported[0]?.hint).toBe("to keep them longer, set retentionDays before audit.prune runs next");
    }
  });

  it("stays silent about the retention while no booted pipeline runs audit.prune", async () => {
    expect(await warned({}, [10, 91, 400], [])).toEqual([]);
    expect(
      await warned(
        {},
        [91],
        [
          {
            name: "other",
            steps: [prunePipeline.steps[0]!].map((step) => ({ ...step, spec: "audit.list", name: "audit.list" })),
          },
        ],
      ),
    ).toEqual([]);
  });

  it("logs an error and stays running when the entries older than the default cannot be counted", async () => {
    const db = createFakePersistence();
    const errors: { message: string; data: Record<string, unknown> | undefined }[] = [];
    const logger: Logger = {
      ...silentLogger,
      error(message, data) {
        errors.push({ message, data });
      },
    };
    const failing = {
      ...db,
      count: async () =>
        err(
          failure("TRANSIENT", "count failed", {
            cause: new Error("database is locked"),
            details: { reason: "storage-busy" },
          }),
        ),
    };
    const instance = boundaryCast<Audit & { overdue: number }>(
      await module.setup(module.configSchema.parse({}), {
        ...makeDeps(db),
        get: () => boundaryCast<never>(failing, "host"),
        logger,
      }),
      "host",
    );
    expect(instance.overdue).toBe(0);
    expect(errors).toEqual([
      {
        message: "audit/persistence: could not count the entries older than 90 days; the retention warning is skipped",
        data: {
          error: "count failed",
          cause: "database is locked",
          code: "TRANSIENT",
          reason: "storage-busy",
          stack: expect.stringContaining("database is locked") as unknown,
        },
      },
    ]);
  });

  it("stays silent when no entry is older than the default, and when retentionDays is set", async () => {
    expect(await warned({}, [10, 89])).toEqual([]);
    expect(await warned({ retentionDays: 365 }, [10, 91, 400])).toEqual([]);
    expect(await warned({ retentionDays: 90 }, [400])).toEqual([]);
  });
});

describe("audit/persistence recordModuleEvent", () => {
  const FINISHED = {
    jobId: "8d2f4c6a-1b3e-4f5a-9c7d-0e1f2a3b4c5d",
    userId: USER,
    kind: "import",
    counts: { "content.pages": { created: 2, failed: 0 }, users: { skipped: 1 } },
  };
  const finished = { kind: "event" as const, name: "transfer.finished" };
  const recordModuleEvent = definePipeline({ name: "auditTransfer", steps: ["audit.recordModuleEvent:userId"] });

  it("records an event without envelope under the trigger's name, with the named user and the rest of its data as params", async () => {
    const { instance, db, logger } = await bootLogged();
    const before = Date.now();
    const res = await runPipeline(
      recordModuleEvent,
      { trigger: finished, payload: FINISHED },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    const [entry] = expectOk(
      await db.findMany<{
        id: string;
        eventId: string | null;
        event: string;
        at: number;
        identityId: string | null;
        ip: string | null;
        params: Record<string, string>;
      }>(COLLECTION, {}),
    ).items;
    expect(entry).toMatchObject({
      eventId: null,
      event: "transfer.finished",
      identityId: USER,
      ip: null,
      params: { jobId: FINISHED.jobId, kind: "import", counts: JSON.stringify(FINISHED.counts) },
    });
    expect(entry?.params).not.toHaveProperty("userId");
    expect(entry?.at).toBeGreaterThanOrEqual(before);
    expect(entry?.at).toBeLessThanOrEqual(Date.now());
    expect(
      logger.lines
        .filter((line) => line.message === "audit")
        .map((line) => [line.data.event, line.data.category, line.data.identityId]),
    ).toEqual([["transfer.finished", "change", USER]]);
    const lists = await runPipeline(
      definePipeline({ name: "list", steps: ["audit.list"] }),
      { payload: { event: "transfer.finished", identityId: USER } },
      { modules: [{ module, instance }] },
    );
    expect(lists.result).toMatchObject({ total: 1 });
  });

  it("records the data as a delivery module hands it over, with the eventId, event and at it adds left out of the params", async () => {
    const { instance, db } = await boot();
    const delivered = withEventIdentity("transfer.finished", FINISHED);
    const res = await runPipeline(
      recordModuleEvent,
      { trigger: { ...finished, deliveryId: "row-9:auditTransfer" }, payload: delivered },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    const [entry] = expectOk(
      await db.findMany<{
        id: string;
        eventId: string | null;
        event: string;
        identityId: string | null;
        params: Record<string, string>;
      }>(COLLECTION, {}),
    ).items;
    expect(entry).toMatchObject({ eventId: "row-9:auditTransfer", event: "transfer.finished", identityId: USER });
    expect(entry?.params).toEqual({ jobId: FINISHED.jobId, kind: "import", counts: JSON.stringify(FINISHED.counts) });
  });

  it("records a redelivery of the same delivery once, keyed by the trigger's deliveryId, and every other delivery anew", async () => {
    const { instance, db } = await boot();
    const delivered = { ...finished, deliveryId: "row-1:auditTransfer" };
    for (const trigger of [delivered, delivered, { ...finished, deliveryId: "row-2:auditTransfer" }]) {
      expect(
        (await runPipeline(recordModuleEvent, { trigger, payload: FINISHED }, { modules: [{ module, instance }] }))
          .status,
      ).toBe(200);
    }
    const entries = expectOk(
      await db.findMany<{ id: string; eventId: string | null }>(COLLECTION, {}, { sort: { eventId: "asc" } }),
    ).items;
    expect(entries.map((entry) => entry.eventId)).toEqual(["row-1:auditTransfer", "row-2:auditTransfer"]);
  });

  it("records every delivery of a trigger without a deliveryId", async () => {
    const { instance, db } = await boot();
    await runPipeline(recordModuleEvent, { trigger: finished, payload: FINISHED }, { modules: [{ module, instance }] });
    await runPipeline(recordModuleEvent, { trigger: finished, payload: FINISHED }, { modules: [{ module, instance }] });
    expect(expectOk(await db.count(COLLECTION, { event: "transfer.finished" }))).toBe(2);
  });

  it("lets audit.anonymize remove the user it recorded", async () => {
    const { instance, db } = await boot();
    await runPipeline(recordModuleEvent, { trigger: finished, payload: FINISHED }, { modules: [{ module, instance }] });
    expect(
      (await runPipeline(anonymizePipeline, { params: { id: USER } }, { modules: [{ module, instance }] })).result,
    ).toEqual({ entries: 1 });
    expect(
      expectOk(
        await db.findOne<{ id: string; identityId: string | null; params: Record<string, string> }>(COLLECTION, {
          event: "transfer.finished",
        }),
      ),
    ).toMatchObject({ identityId: null, params: { jobId: FINISHED.jobId, kind: "import" } });
  });

  it("records nothing for the same data through audit.record, which needs the event envelope", async () => {
    const { instance, db } = await boot();
    const res = await runPipeline(
      recordPipeline,
      { trigger: finished, payload: FINISHED },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(500);
    expect(res.error).toContain("payload is not event data");
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(0);
  });

  it("answers 400 and records nothing without a user id in the named member or outside an event run", async () => {
    const { instance, db } = await boot();
    const withoutUser = await runPipeline(
      recordModuleEvent,
      { trigger: finished, payload: { ...FINISHED, userId: undefined } },
      { modules: [{ module, instance }] },
    );
    expect(withoutUser).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(withoutUser.error).toContain("no user id in userId");
    const fromHttp = await runPipeline(recordModuleEvent, { payload: FINISHED }, { modules: [{ module, instance }] });
    expect(fromHttp).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(0);
  });

  it("keeps the counts of an export, whose areas are numbers or objects of numbers", async () => {
    const { instance, db } = await boot();
    const counts = { content: { pages: 3, news: 1 }, media: 4, framing: 0, users: 2 };
    await runPipeline(
      recordModuleEvent,
      { trigger: finished, payload: { ...FINISHED, kind: "export", counts } },
      { modules: [{ module, instance }] },
    );
    expect(
      expectOk(
        await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { event: "transfer.finished" }),
      )?.params.counts,
    ).toBe(JSON.stringify(counts));
  });

  it("answers 400 naming audit.record for data that carries an event envelope, and records nothing", async () => {
    const { instance, db } = await boot();
    const envelope = {
      eventId: "e1",
      event: "user.updated",
      at: 1,
      identity: { id: "admin", claims: {} },
      params: { id: USER },
      userId: USER,
      result: { id: USER, username: "nora", roles: ["editor"] },
    };
    const res = await runPipeline(
      recordModuleEvent,
      { trigger: { kind: "event", name: "user.updated" }, payload: envelope },
      { modules: [{ module, instance }] },
    );
    expect(res).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(res.error).toContain("audit.record");
    expect(res.error).toContain("events.emit step (identity)");
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(0);
  });

  it("keeps only strings, numbers, booleans and plain objects of counts, each bounded, and logs what it stored", async () => {
    const { instance, db, logger } = await bootLogged();
    const payload = {
      userId: USER,
      note: `line one\nline two${"x".repeat(400)}`,
      ratio: 0.5,
      done: true,
      endless: Number.POSITIVE_INFINITY,
      record: { id: "u9", username: "nora", email: "nora@example.org" },
      people: [{ id: "u9" }],
      tags: ["a", "b"],
      deep: { content: { pages: { created: 1 } } },
      mixed: { created: 1, label: "x" },
      wide: Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`collection${index}`, index])),
      "bad key": "x",
      nothing: null,
    };
    const res = await runPipeline(
      recordModuleEvent,
      { trigger: { kind: "event", name: "things.done" }, payload },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    const params = expectOk(
      await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { event: "things.done" }),
    )?.params;
    expect(Object.keys(params ?? {}).sort()).toEqual(["done", "note", "ratio"]);
    expect(params).toMatchObject({ ratio: "0.5", done: "true" });
    expect(params?.note).toHaveLength(256);
    expect(params?.note?.startsWith("line one line two")).toBe(true);
    const [line] = logger.lines.filter((entry) => entry.message === "audit");
    expect(line?.data.params).toEqual(params);
  });

  it("lets audit.anonymize remove a user id the data carries in another member or as a key of its counts", async () => {
    const { instance, db } = await boot();
    await runPipeline(
      recordModuleEvent,
      {
        trigger: { kind: "event", name: "things.done" },
        payload: { userId: "admin-1", target: USER, perUser: { [USER]: 2, other: 1 }, kind: "import" },
      },
      { modules: [{ module, instance }] },
    );
    const before = expectOk(
      await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { event: "things.done" }),
    )?.params;
    expect(Object.keys(before ?? {}).sort()).toEqual(["kind", "perUser", "target"]);
    expect(
      (await runPipeline(anonymizePipeline, { params: { id: USER } }, { modules: [{ module, instance }] })).result,
    ).toEqual({ entries: 1 });
    expect(
      expectOk(
        await db.findOne<{ id: string; identityId: string | null; params: Record<string, string> }>(COLLECTION, {
          event: "things.done",
        }),
      ),
    ).toMatchObject({ identityId: "admin-1", params: { kind: "import" } });
    expect(JSON.stringify(expectOk(await db.findMany(COLLECTION, {})).items)).not.toContain(USER);
  });

  it("refuses at attach a pipeline that records an event no module declares in its emits", async () => {
    const { instance } = await boot({ securityEvents: false });
    const step = {
      spec: "audit.recordModuleEvent:userId",
      name: "audit.recordModuleEvent",
      module: "audit/persistence",
      description: { summary: "", reads: ["payload"], writes: [] },
    };
    const manifest = (event: string, emits: string[]): Manifest => ({
      ...EMPTY_MANIFEST,
      modules: [
        {
          name: "transfer/default",
          use: "transfer",
          version: null,
          provides: [],
          requires: [],
          optional: [],
          config: { schema: {}, variables: [] },
          steps: [],
          eventHook: false,
          atomicScope: false,
          emits,
        },
      ],
      pipelines: [{ name: "auditThings", steps: [step] }],
      triggers: { http: [], events: [{ event, pipeline: "auditThings" }], crons: [] },
    });
    const attach = (described: Manifest) =>
      module.attach?.(instance, {
        describe: () => described,
        observe: () => () => {},
        health: () => ({ ok: true, restartRequired: false, modules: [] }),
      });
    expect(() => attach(manifest("transfer.finished", ["transfer.finished"]))).not.toThrow();
    expect(() => attach(manifest("page.updated", ["transfer.finished"]))).toThrow(
      "page.updated (pipeline auditThings)",
    );
  });

  it("refuses to boot without a member name or with one that is no plain name", async () => {
    const { instance } = await boot();
    expect(() =>
      runPipeline(
        definePipeline({ name: "bare", steps: ["audit.recordModuleEvent"] }),
        {},
        { modules: [{ module, instance }] },
      ),
    ).toThrow('step "audit.recordModuleEvent" requires an argument');
    for (const member of ["user.id", "user id", "1user"]) {
      expect(() =>
        runPipeline(
          definePipeline({ name: "bad", steps: [`audit.recordModuleEvent:${member}`] }),
          {},
          { modules: [{ module, instance }] },
        ),
      ).toThrow(`not "${member}"`);
    }
  });
});
