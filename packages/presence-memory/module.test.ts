import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, checkBoot, defineModule } from "@michaelthielemann/kestrel";
import { createContext, isStepFactory, type Context, type Step } from "@michaelthielemann/kestrel/context";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module from "./module.ts";

const deps: Deps = {
  get: () => {
    throw new Error("not needed");
  },
  find: () => undefined,
  logger: silentLogger,
  root: process.cwd(),
  eventTriggers: [],
};

async function bootPresence(config: Record<string, unknown> = {}) {
  return module.setup(module.configSchema.parse(config), deps);
}

const AS: Record<string, Step> = {
  "test.as": async (ctx: Context) => {
    const id = ctx.headers["x-test-user"];
    return ok(
      id === undefined ? ctx : { ...ctx, identity: { id, claims: { username: ctx.headers["x-test-name"] ?? "" } } },
    );
  },
};
const WRITES = { "test.as": ["identity?"] };

const touch = definePipeline({ name: "touch", steps: ["test.as", "presence.touch:pages"] });
const leave = definePipeline({ name: "leave", steps: ["test.as", "presence.leave:pages"] });
const leaveAll = definePipeline({ name: "leaveAll", steps: ["test.as", "presence.leaveAll"] });
const touchNews = definePipeline({ name: "touchNews", steps: ["test.as", "presence.touch:news"] });
const peek = definePipeline({ name: "peek", steps: ["test.as", "presence.peek:pages"] });
const peekNews = definePipeline({ name: "peekNews", steps: ["test.as", "presence.peek:news"] });
const peekSingle = definePipeline({ name: "peekSingle", steps: ["test.as", "presence.peek:pages?single"] });

function runner(instance: unknown) {
  return (pipeline: Parameters<typeof runPipeline>[0], input: ReturnType<typeof as>) =>
    runPipeline(pipeline, input, { modules: [{ module, instance }], steps: AS, writes: WRITES });
}

function as(user: string, name: string, id?: string) {
  return { headers: { "x-test-user": user, "x-test-name": name }, params: id === undefined ? {} : { id } };
}

describe("presence/memory steps via runPipeline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("touch answers the names of the others present and never the caller's", async () => {
    const instance = await bootPresence();
    const run = runner(instance);
    expect((await run(touch, as("u1", "Ada", "p1"))).result).toEqual({ present: [] });
    expect((await run(touch, as("u2", "Grace", "p1"))).result).toEqual({ present: ["Ada"] });
    expect((await run(touch, as("u1", "Ada", "p1"))).result).toEqual({ present: ["Grace"] });
  });

  it("keeps types, record ids and the record of a single type apart", async () => {
    const instance = await bootPresence();
    const run = runner(instance);
    await run(touch, as("u1", "Ada", "p1"));
    await run(touch, as("u2", "Grace"));
    expect((await run(touch, as("u3", "Alan", "p2"))).result).toEqual({ present: [] });
    expect((await run(touchNews, as("u3", "Alan", "p1"))).result).toEqual({ present: [] });
    expect((await run(touch, as("u3", "Alan"))).result).toEqual({ present: ["Grace"] });
  });

  it("ends a presence 90 seconds after the last touch", async () => {
    vi.useFakeTimers();
    const instance = await bootPresence();
    const run = runner(instance);
    await run(touch, as("u1", "Ada", "p1"));
    vi.advanceTimersByTime(89_000);
    expect((await run(touch, as("u2", "Grace", "p1"))).result).toEqual({ present: ["Ada"] });
    vi.advanceTimersByTime(1_000);
    expect((await run(touch, as("u2", "Grace", "p1"))).result).toEqual({ present: [] });
  });

  it("leave removes the caller's presence at once, leaveAll every one of it", async () => {
    const instance = await bootPresence();
    const run = runner(instance);
    await run(touch, as("u1", "Ada", "p1"));
    await run(touch, as("u1", "Ada", "p2"));
    const left = await run(leave, as("u1", "Ada", "p1"));
    expect(left).toMatchObject({ status: 200, result: { ok: true } });
    expect((await run(touch, as("u2", "Grace", "p1"))).result).toEqual({ present: [] });
    expect((await run(leaveAll, as("u1", "Ada"))).status).toBe(200);
    expect((await run(touch, as("u2", "Grace", "p2"))).result).toEqual({ present: [] });
  });

  it("shows the identity id when the name claim is empty, and reads the claim nameClaim names", async () => {
    const instance = await bootPresence();
    const run = runner(instance);
    await run(touch, as("u1", " ", "p1"));
    expect((await run(touch, as("u2", "Grace", "p1"))).result).toEqual({ present: ["u1"] });

    const named = await bootPresence({ nameClaim: "displayName" });
    const withClaim: Record<string, Step> = {
      "test.as": async (ctx: Context) =>
        ok({
          ...ctx,
          identity: { id: ctx.headers["x-test-user"] ?? "", claims: { username: "login-name", displayName: "Ada L." } },
        }),
    };
    await runPipeline(touch, as("u1", ""), {
      modules: [{ module, instance: named }],
      steps: withClaim,
      writes: WRITES,
    });
    expect(
      (
        await runPipeline(touch, as("u2", ""), {
          modules: [{ module, instance: named }],
          steps: withClaim,
          writes: WRITES,
        })
      ).result,
    ).toEqual({ present: ["Ada L."] });
  });

  it("holds at most maxEntries", async () => {
    const instance = await bootPresence({ maxEntries: 2 });
    const run = runner(instance);
    for (const user of ["u1", "u2", "u3", "u4"]) await run(touch, as(user, user.toUpperCase(), "p1"));
    expect((await run(touch, as("u5", "U5", "p1"))).result).toEqual({ present: ["U4"] });
  });

  it("refuses a caller without an identity with 401 and a record id over 200 characters with 400", async () => {
    const instance = await bootPresence();
    const anonymous = await runPipeline(
      touch,
      { params: { id: "p1" } },
      { modules: [{ module, instance }], steps: AS, writes: WRITES },
    );
    expect(anonymous).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    const long = await runPipeline(touch, as("u1", "Ada", "x".repeat(201)), {
      modules: [{ module, instance }],
      steps: AS,
      writes: WRITES,
    });
    expect(long).toMatchObject({ status: 400, code: "VALIDATION" });
    expect((await runner(instance)(touch, as("u2", "Grace", "x".repeat(201).slice(0, 200)))).result).toEqual({
      present: [],
    });
  });

  it("counts a character of a record id outside the first 65536 once", async () => {
    const instance = await bootPresence({ peek: true });
    const options = { modules: [{ module, instance }], steps: AS, writes: WRITES };
    const statuses = async (id: string) => [
      (await runPipeline(touch, as("u1", "Ada", id), options)).status,
      (await runPipeline(peek, asking("u1", id), options)).status,
    ];
    expect(await statuses("\u{1F600}".repeat(200))).toEqual([200, 200]);
    expect(await statuses("\u{1F600}".repeat(201))).toEqual([400, 400]);
  });

  it("refuses a step without a type argument at boot", async () => {
    const instance = await bootPresence();
    const steps = module.steps?.(instance);
    const factory = steps?.touch;
    expect(typeof factory).toBe("function");
    expect(() => Reflect.apply(factory ?? (() => undefined), undefined, [""])).toThrow(/needs a type argument/);
  });

  it("rejects an unknown config key", () => {
    expect(() => module.configSchema.parse({ ttl: 90 })).toThrow();
  });
});

function asking(user: string, ids?: unknown) {
  return {
    headers: { "x-test-user": user, "x-test-name": user },
    params: {},
    payload: ids === undefined ? {} : { ids },
  };
}

describe("presence.peek", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function booted() {
    const instance = await bootPresence({ peek: true });
    return runner(instance);
  }

  it("answers for every asked id the names of the others present, never the caller's own", async () => {
    const run = await booted();
    await run(touch, as("u1", "Ada", "p1"));
    await run(touch, as("u2", "Grace", "p1"));
    await run(touch, as("u2", "Grace", "p2"));
    expect((await run(peek, asking("u1", "p1,p2,p3"))).result).toEqual({
      present: { p1: ["Grace"], p2: ["Grace"], p3: [] },
    });
    expect((await run(peek, asking("u3", "p1,p1"))).result).toEqual({ present: { p1: ["Ada", "Grace"] } });
  });

  it("never names an id the caller did not ask for, nor the same id of another type", async () => {
    const run = await booted();
    await run(touch, as("u1", "Ada", "p1"));
    await run(touch, as("u1", "Ada", "p2"));
    await run(touch, as("u1", "Ada"));
    expect((await run(peek, asking("u2", "p1"))).result).toStrictEqual({ present: { p1: ["Ada"] } });
    expect((await run(peekNews, asking("u2", "p1"))).result).toStrictEqual({ present: { p1: [] } });
  });

  it("answers the record of a single type under the empty id when the step names a single document", async () => {
    const run = await booted();
    await run(touch, as("u1", "Ada"));
    await run(touch, as("u1", "Ada", "p1"));
    expect((await run(peekSingle, asking("u2"))).result).toStrictEqual({ present: { "": ["Ada"] } });
    expect(await run(peekSingle, asking("u2", "p1"))).toMatchObject({
      status: 400,
      code: "VALIDATION",
      error: "presence.peek:pages?single was given ids, and a single document is asked without",
    });
  });

  it("refuses a call without ids for a type of many documents", async () => {
    const run = await booted();
    for (const ids of [undefined, "", " , "])
      expect(await run(peek, asking("u1", ids))).toMatchObject({
        status: 400,
        code: "VALIDATION",
        error: "presence.peek:pages was given no ids",
      });
  });

  it("drops the spaces around an id and the empty parts between commas", async () => {
    const run = await booted();
    await run(touch, as("u1", "Ada", "p1"));
    expect((await run(peek, asking("u2", " p1 ,, p2,p1"))).result).toStrictEqual({ present: { p1: ["Ada"], p2: [] } });
  });

  it("refuses an argument option it does not know at boot", async () => {
    const instance = await bootPresence({ peek: true });
    const factory = module.steps?.(instance).peek;
    for (const arg of ["pages?singel", "?single", "pages?"])
      expect(() => Reflect.apply(factory ?? (() => undefined), undefined, [arg])).toThrow(
        "presence.peek takes <type> or <type>?single",
      );
  });

  it("takes an id that names a property of every object as a plain id", async () => {
    const run = await booted();
    await run(touch, as("u1", "Ada", "__proto__"));
    const answer = await run(peek, asking("u2", "__proto__,constructor"));
    expect(JSON.stringify(answer.result)).toBe('{"present":{"__proto__":["Ada"],"constructor":[]}}');
  });

  it("leaves an expired presence out and extends none", async () => {
    vi.useFakeTimers();
    const run = await booted();
    await run(touch, as("u1", "Ada", "p1"));
    vi.advanceTimersByTime(89_000);
    expect((await run(peek, asking("u2", "p1"))).result).toEqual({ present: { p1: ["Ada"] } });
    vi.advanceTimersByTime(1_000);
    expect((await run(peek, asking("u2", "p1"))).result).toEqual({ present: { p1: [] } });
  });

  it("does not mark the caller, so two callers who peek do not see each other", async () => {
    const run = await booted();
    expect((await run(peek, asking("u1", "p1"))).result).toEqual({ present: { p1: [] } });
    expect((await run(peek, asking("u2", "p1"))).result).toEqual({ present: { p1: [] } });
    expect((await run(peek, asking("u1", "p1"))).result).toEqual({ present: { p1: [] } });
    expect((await run(touch, as("u3", "Alan", "p1"))).result).toEqual({ present: [] });
  });

  it("answers 200 distinct ids and refuses one more with 400, naming the cause and the fix apart", async () => {
    const instance = await bootPresence({ peek: true });
    const ids = Array.from({ length: 201 }, (_, i) => `p${String(i)}`);
    const full = await runner(instance)(peek, asking("u1", [...ids.slice(0, 200), "p0"].join(",")));
    expect(full.status).toBe(200);
    const factory = module.steps?.(instance).peek;
    if (!isStepFactory(factory)) throw new Error("presence.peek is no step factory");
    const step = factory("pages");
    const over = await runner(instance)(peek, asking("u1", ids.join(",")));
    expect(over).toMatchObject({
      status: 400,
      code: "VALIDATION",
      error: "presence.peek:pages was asked for 201 ids, more than the 200 one call answers",
    });
    expect(await hintOf(step, ids.join(","))).toBe("Ask for at most 200 ids per call.");
  });

  it("refuses ids that are no text, an id over 200 characters and a caller without an identity", async () => {
    const instance = await bootPresence({ peek: true });
    const run = runner(instance);
    for (const ids of [5, { a: "b" }, ["p1", "p2"]])
      expect(await run(peek, asking("u1", ids))).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(await run(peek, asking("u1", "x".repeat(201)))).toMatchObject({
      status: 400,
      error: "presence.peek:pages was given an id longer than 200 characters",
    });
    expect(
      await runPipeline(
        peek,
        { payload: { ids: "p1" } },
        { modules: [{ module, instance }], steps: AS, writes: WRITES },
      ),
    ).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  });

  it("is refused at boot while the option peek is off, which it is unless set", async () => {
    for (const config of [{}, { peek: false }]) {
      const instance = await bootPresence(config);
      const factory = module.steps?.(instance).peek;
      expect(() => Reflect.apply(factory ?? (() => undefined), undefined, ["pages"])).toThrow(
        "the config option peek of presence/memory is off; set peek: true in the config of presence/memory, or remove the step",
      );
      expect((await runner(instance)(touch, as("u1", "Ada", "p1"))).result).toEqual({ present: [] });
    }
  });

  it("names the option in the error of a boot with a pipeline that uses it", async () => {
    const boot = bootKestrel({
      config: { modules: [{ use: "./presence", config: {} }], triggers: [], http: null },
      modules: { "./presence": module },
      pipelines: [definePipeline({ name: "peek", steps: ["presence.peek:pages"] })],
      logger: silentLogger,
    });
    await expect(boot).rejects.toThrow(
      'could not build step "presence.peek:pages": the config option peek of presence/memory is off; set peek: true in the config of presence/memory, or remove the step',
    );
  });

  it("leaves the module in place for a boot check when the option is off", async () => {
    const found = await checkBoot(
      {
        config: { modules: [{ use: "./presence", config: {} }], triggers: [], http: null },
        modules: { "./presence": module },
        pipelines: [
          definePipeline({ name: "peek", steps: ["presence.peek:pages"] }),
          definePipeline({ name: "signOut", steps: ["presence.leaveAll"] }),
        ],
        logger: silentLogger,
      },
      { setup: "all" },
    );
    expect(found.errors).toMatchObject([{ code: "step-argument", module: "presence/memory" }]);
    expect(found.errors).toHaveLength(1);
  });
});

async function hintOf(step: Step, ids: string): Promise<string | undefined> {
  const ctx = createContext({ trigger: { kind: "http", name: "test" }, payload: { ids } });
  const outcome = await step({ ...ctx, identity: { id: "u1", claims: {} } });
  return isErr(outcome) ? outcome.error.hint : undefined;
}

describe("presence/memory behind the core http server", () => {
  it("writes no name and no identity into any log line, also for refused calls", async () => {
    const lines: string[] = [];
    const capture: Logger = {
      step: (entry) => lines.push(JSON.stringify(entry)),
      info: (message, data) => lines.push(JSON.stringify({ message, ...data })),
      warn: (message, data) => lines.push(JSON.stringify({ message, ...data })),
      error: (message, data) => lines.push(JSON.stringify({ message, ...data })),
    };
    const signIn = defineModule({
      name: "signin/test",
      provides: [],
      requires: [],
      configSchema: z.object({}),
      async setup() {
        return {};
      },
      steps: () => AS_STEPS,
      describe: () => ({
        as: { summary: "Takes the identity from test headers", reads: ["headers"], writes: ["identity"] },
      }),
    });
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "./signin", config: {} },
          { use: "./presence", config: { peek: true } },
        ],
        triggers: [
          { http: "POST /presence/pages/:id", pipeline: "touch" },
          { http: "DELETE /presence/pages/:id", pipeline: "leave" },
          { http: "POST /presence/leave", pipeline: "leaveAll" },
          { http: "GET /presence/pages", pipeline: "peek" },
        ],
        http: { port: 0 },
      },
      modules: { "./signin": signIn, "./presence": module },
      pipelines: [
        definePipeline({ name: "touch", steps: ["signin.as", "presence.touch:pages"] }),
        definePipeline({ name: "leave", steps: ["signin.as", "presence.leave:pages"] }),
        definePipeline({ name: "leaveAll", steps: ["signin.as", "presence.leaveAll"] }),
        definePipeline({ name: "peek", steps: ["signin.as", "presence.peek:pages"] }),
      ],
      logger: capture,
    });
    try {
      const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
      const call = (method: string, path: string, user?: string, name?: string) =>
        fetch(`${base}${path}`, {
          method,
          headers: user === undefined ? {} : { "x-test-user": user, "x-test-name": name ?? "" },
        });
      expect((await call("POST", "/presence/pages/p1", "ident-ada", "Ada Lovelace")).status).toBe(200);
      const answer = await call("POST", "/presence/pages/p1", "ident-grace", "Grace Hopper");
      expect(await answer.json()).toEqual({ present: ["Ada Lovelace"] });
      const peeked = await call("GET", "/presence/pages?ids=p1,p2", "ident-alan", "Alan Turing");
      expect(await peeked.json()).toEqual({ present: { p1: ["Ada Lovelace", "Grace Hopper"], p2: [] } });
      const repeated = await call("GET", "/presence/pages?ids=p1&ids=p2", "ident-ada", "Ada Lovelace");
      expect(repeated.status).toBe(400);
      const refused = await call(
        "GET",
        `/presence/pages?ids=${Array.from({ length: 201 }, (_, i) => `p${String(i)}`).join(",")}`,
        "ident-alan",
        "Alan Turing",
      );
      expect(refused.status).toBe(400);
      expect(await refused.text()).not.toContain("Ask for at most");
      expect((await call("POST", `/presence/pages/${"x".repeat(201)}`, "ident-grace", "Grace Hopper")).status).toBe(
        400,
      );
      expect((await call("POST", "/presence/pages/p1")).status).toBe(401);
      expect((await call("DELETE", "/presence/pages/p1", "ident-ada", "Ada Lovelace")).status).toBe(200);
      expect((await call("POST", "/presence/leave", "ident-grace", "Grace Hopper")).status).toBe(200);
    } finally {
      await kestrel.stop();
    }
    const logged = lines.join("\n");
    expect(lines.some((line) => line.includes("presence.touch:pages"))).toBe(true);
    expect(lines.some((line) => line.includes("presence.peek:pages"))).toBe(true);
    for (const secret of [
      "Ada",
      "Lovelace",
      "Grace",
      "Hopper",
      "Alan",
      "Turing",
      "ident-ada",
      "ident-grace",
      "ident-alan",
    ])
      expect(logged).not.toContain(secret);
  });
});

const AS_STEPS: Record<string, Step> = {
  as: async (ctx: Context) =>
    ok({
      ...ctx,
      identity: { id: ctx.headers["x-test-user"] ?? "", claims: { username: ctx.headers["x-test-name"] ?? "" } },
    }),
};
