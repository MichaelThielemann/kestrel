import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule } from "@michaelthielemann/kestrel";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module from "./module.ts";

const deps: Deps = { get: () => { throw new Error("not needed"); }, find: () => undefined, logger: silentLogger, root: process.cwd(), eventTriggers: [] };

async function bootPresence(config: Record<string, unknown> = {}) {
  return module.setup(module.configSchema.parse(config), deps);
}

const AS: Record<string, Step> = {
  "test.as": async (ctx: Context) => {
    const id = ctx.headers["x-test-user"];
    return ok(id === undefined ? ctx : { ...ctx, identity: { id, claims: { username: ctx.headers["x-test-name"] ?? "" } } });
  },
};
const WRITES = { "test.as": ["identity?"] };

const touch = definePipeline({ name: "touch", steps: ["test.as", "presence.touch:pages"] });
const leave = definePipeline({ name: "leave", steps: ["test.as", "presence.leave:pages"] });
const leaveAll = definePipeline({ name: "leaveAll", steps: ["test.as", "presence.leaveAll"] });
const touchNews = definePipeline({ name: "touchNews", steps: ["test.as", "presence.touch:news"] });

function runner(instance: unknown) {
  return (pipeline: Parameters<typeof runPipeline>[0], input: ReturnType<typeof as>) => runPipeline(pipeline, input, { modules: [{ module, instance }], steps: AS, writes: WRITES });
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
    const withClaim: Record<string, Step> = { "test.as": async (ctx: Context) => ok({ ...ctx, identity: { id: ctx.headers["x-test-user"] ?? "", claims: { username: "login-name", displayName: "Ada L." } } }) };
    await runPipeline(touch, as("u1", ""), { modules: [{ module, instance: named }], steps: withClaim, writes: WRITES });
    expect((await runPipeline(touch, as("u2", ""), { modules: [{ module, instance: named }], steps: withClaim, writes: WRITES })).result).toEqual({ present: ["Ada L."] });
  });

  it("holds at most maxEntries", async () => {
    const instance = await bootPresence({ maxEntries: 2 });
    const run = runner(instance);
    for (const user of ["u1", "u2", "u3", "u4"]) await run(touch, as(user, user.toUpperCase(), "p1"));
    expect((await run(touch, as("u5", "U5", "p1"))).result).toEqual({ present: ["U4"] });
  });

  it("refuses a caller without an identity with 401 and a record id over 200 characters with 400", async () => {
    const instance = await bootPresence();
    const anonymous = await runPipeline(touch, { params: { id: "p1" } }, { modules: [{ module, instance }], steps: AS, writes: WRITES });
    expect(anonymous).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    const long = await runPipeline(touch, as("u1", "Ada", "x".repeat(201)), { modules: [{ module, instance }], steps: AS, writes: WRITES });
    expect(long).toMatchObject({ status: 400, code: "VALIDATION" });
    expect((await runner(instance)(touch, as("u2", "Grace", "x".repeat(201).slice(0, 200)))).result).toEqual({ present: [] });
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
      describe: () => ({ as: { summary: "Takes the identity from test headers", reads: ["headers"], writes: ["identity"] } }),
    });
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "./signin", config: {} },
          { use: "./presence", config: {} },
        ],
        triggers: [
          { http: "POST /presence/pages/:id", pipeline: "touch" },
          { http: "DELETE /presence/pages/:id", pipeline: "leave" },
          { http: "POST /presence/leave", pipeline: "leaveAll" },
        ],
        http: { port: 0 },
      },
      modules: { "./signin": signIn, "./presence": module },
      pipelines: [
        definePipeline({ name: "touch", steps: ["signin.as", "presence.touch:pages"] }),
        definePipeline({ name: "leave", steps: ["signin.as", "presence.leave:pages"] }),
        definePipeline({ name: "leaveAll", steps: ["signin.as", "presence.leaveAll"] }),
      ],
      logger: capture,
    });
    try {
      const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
      const call = (method: string, path: string, user?: string, name?: string) =>
        fetch(`${base}${path}`, { method, headers: user === undefined ? {} : { "x-test-user": user, "x-test-name": name ?? "" } });
      expect((await call("POST", "/presence/pages/p1", "ident-ada", "Ada Lovelace")).status).toBe(200);
      const answer = await call("POST", "/presence/pages/p1", "ident-grace", "Grace Hopper");
      expect(await answer.json()).toEqual({ present: ["Ada Lovelace"] });
      expect((await call("POST", `/presence/pages/${"x".repeat(201)}`, "ident-grace", "Grace Hopper")).status).toBe(400);
      expect((await call("POST", "/presence/pages/p1")).status).toBe(401);
      expect((await call("DELETE", "/presence/pages/p1", "ident-ada", "Ada Lovelace")).status).toBe(200);
      expect((await call("POST", "/presence/leave", "ident-grace", "Grace Hopper")).status).toBe(200);
    } finally {
      await kestrel.stop();
    }
    const logged = lines.join("\n");
    expect(lines.some((line) => line.includes("presence.touch:pages"))).toBe(true);
    for (const secret of ["Ada", "Lovelace", "Grace", "Hopper", "ident-ada", "ident-grace"]) expect(logged).not.toContain(secret);
  });
});

const AS_STEPS: Record<string, Step> = {
  as: async (ctx: Context) => ok({ ...ctx, identity: { id: ctx.headers["x-test-user"] ?? "", claims: { username: ctx.headers["x-test-name"] ?? "" } } }),
};
