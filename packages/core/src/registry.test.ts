import { describe, it, expect } from "vitest";
import { boundaryCast } from "./cast.ts";
import { stepFactory, type Context, type Step, type StepMap } from "./context.ts";
import type { StepDescription } from "./defineModule.ts";
import { KestrelBootError } from "./errors.ts";
import { PLACEHOLDER_ARG, StepRegistry } from "./registry.ts";
import { ok } from "./result.ts";

const pass = async (ctx: Context) => ok(ctx);
const flat = (summary: string): StepDescription => ({ summary, reads: [], writes: [] });

function context(): Context {
  return {
    runId: "test",
    trigger: { kind: "http", name: "t" },
    payload: {},
    body: {},
    query: {},
    params: {},
    headers: {},
    files: [],
    fail: () => {
      throw new Error();
    },
    done: () => {
      throw new Error();
    },
  };
}

describe("StepRegistry", () => {
  it("registers under <prefix>.<key>", () => {
    const r = new StepRegistry();
    r.register("authn/single", "authn", { requireUser: pass }, { requireUser: flat("requireUser") });
    expect(r.has("authn.requireUser")).toBe(true);
    expect(r.resolve("authn.requireUser").name).toBe("authn.requireUser");
  });

  it("rejects duplicate step names", () => {
    const r = new StepRegistry();
    r.register("a/x", "a", { s: pass }, { s: flat("s") });
    expect(() => r.register("a/y", "a", { s: pass }, { s: flat("s") })).toThrow(KestrelBootError);
  });

  it("unknown step is a boot error naming the pipeline", () => {
    const r = new StepRegistry();
    expect(() => r.resolve("nope.step", "pipelines/p")).toThrow(/\[pipelines\/p\] unknown step "nope.step"/);
  });

  it("builds factory steps with the argument at resolve time", async () => {
    const r = new StepRegistry();
    r.register(
      "authz/roles",
      "authz",
      { require: stepFactory((perm: string) => async (ctx: Context) => ok({ ...ctx, result: perm })) },
      { require: (perm) => flat(`require ${perm}`) },
    );
    const step = r.resolve("authz.require:pages.write");
    const out = await step.fn(context());
    expect(out.ok && out.value.result).toBe("pages.write");
  });

  it("argument on a plain step is a boot error and never calls the step", () => {
    const r = new StepRegistry();
    let called = false;
    r.register(
      "a/x",
      "a",
      {
        s: async (ctx: Context) => {
          called = true;
          return ok(ctx);
        },
      },
      { s: flat("s") },
    );
    expect(() => r.resolve("a.s:arg")).toThrow(/\[pipeline\] step "a.s" does not accept an argument/);
    expect(called).toBe(false);
  });

  it("a factory step without an argument is a boot error", () => {
    const r = new StepRegistry();
    r.register(
      "authz/roles",
      "authz",
      { require: stepFactory((perm: string) => async (ctx: Context) => ok({ ...ctx, result: perm })) },
      { require: () => flat("require") },
    );
    expect(() => r.resolve("authz.require", "pipelines/p")).toThrow(
      '[pipelines/p] step "authz.require" requires an argument; write "authz.require:<arg>" (require)',
    );
  });

  it("empty argument is a boot error", () => {
    const r = new StepRegistry();
    r.register("a/x", "a", { s: pass }, { s: flat("s") });
    expect(() => r.resolve("a.s:")).toThrow(/empty argument/);
  });

  it("attaches step descriptions, per argument for factories", () => {
    const r = new StepRegistry();
    r.register(
      "a/x",
      "a",
      { plain: pass, withArg: stepFactory((arg: string) => async (ctx: Context) => ok({ ...ctx, result: arg })) },
      {
        plain: flat("plain"),
        withArg: (arg) => flat(`with ${arg}`),
      },
    );
    expect(r.resolve("a.plain").description).toEqual({ summary: "plain", reads: [], writes: [] });
    expect(r.resolve("a.withArg:pages").description).toEqual({ summary: "with pages", reads: [], writes: [] });
    expect(() => r.register("b/x", "b", { s: pass }, { s: flat("s"), nope: flat("nope") })).toThrow(/does not exist/);
  });

  it("registers steps provided via the prototype chain (class-instance step maps)", async () => {
    class Steps {
      [key: string]: Step;
      async requireUser(ctx: Context) {
        return ok(ctx);
      }
    }
    const r = new StepRegistry();
    const instance: StepMap = new Steps();
    r.register("authn/single", "authn", instance, { requireUser: flat("requireUser") });
    expect(r.has("authn.requireUser")).toBe(true);
    const step = r.resolve("authn.requireUser");
    const ctx = context();
    expect(await step.fn(ctx)).toEqual(ok(ctx));
  });

  it("rejects a step without a describe() entry", () => {
    const r = new StepRegistry();
    expect(() => r.register("a/x", "a", { s: pass })).toThrow(/\[a\/x\] step "a\.s" has no describe\(\) entry/);
  });

  it("rejects a function describe() entry for a step that takes no argument", () => {
    const r = new StepRegistry();
    expect(() => r.register("a/x", "a", { s: pass }, { s: () => flat("s") })).toThrow(
      /its describe\(\) entry is a function/,
    );
  });

  it("accepts reads and writes that follow the path grammar", () => {
    const r = new StepRegistry();
    r.register(
      "a/x",
      "a",
      { s: pass },
      {
        s: {
          summary: "s",
          reads: ["payload.id", "result.items", "identity", "verifiedUser?"],
          writes: ["result.llms", "identity?", "params.slug-2"],
        },
      },
    );
    expect(r.resolve("a.s").description.reads).toEqual(["payload.id", "result.items", "identity", "verifiedUser?"]);
    expect(r.resolve("a.s").description.writes).toEqual(["result.llms", "identity?", "params.slug-2"]);
  });

  it("rejects an invalid write path naming module and step", () => {
    const r = new StepRegistry();
    expect(() =>
      r.register("a/x", "a", { s: pass }, { s: { summary: "s", reads: [], writes: ["result..id"] } }),
    ).toThrow(/\[a\/x\] step "a\.s" declares an invalid write path "result\.\.id"; use member names joined by dots/);
    expect(() => r.register("b/x", "b", { s: pass }, { s: { summary: "s", reads: [], writes: ["1result"] } })).toThrow(
      /invalid write path "1result"/,
    );
  });

  it("rejects an invalid read path", () => {
    const r = new StepRegistry();
    expect(() =>
      r.register("a/x", "a", { s: pass }, { s: { summary: "s", reads: ["result identity"], writes: [] } }),
    ).toThrow(/invalid read path "result identity"/);
  });

  it("accepts each declared effect and a description without one", () => {
    const r = new StepRegistry();
    r.register(
      "a/x",
      "a",
      { n: pass, r: pass, w: pass, u: pass },
      {
        n: { ...flat("n"), effect: "none" },
        r: { ...flat("r"), effect: "read" },
        w: { ...flat("w"), effect: "write" },
        u: flat("u"),
      },
    );
    expect(r.names().sort()).toEqual(["a.n", "a.r", "a.u", "a.w"]);
  });

  it("accepts a boolean storesDocument and rejects any other value naming module and step", () => {
    expect(() =>
      new StepRegistry().register("a/x", "a", { s: pass }, { s: { ...flat("s"), storesDocument: false } }),
    ).not.toThrow();
    expect(() =>
      new StepRegistry().register("a/x", "a", { s: pass }, { s: { ...flat("s"), storesDocument: true } }),
    ).not.toThrow();
    expect(() =>
      new StepRegistry().register("a/x", "a", { s: pass }, { s: Object.assign(flat("s"), { storesDocument: "no" }) }),
    ).toThrow(/\[a\/x\] step "a\.s" declares storesDocument "no"; write true or false/);
  });

  it("rejects an effect other than none, read and write naming module and step", () => {
    const r = new StepRegistry();
    expect(() => r.register("a/x", "a", { s: pass }, { s: Object.assign(flat("s"), { effect: "writes" }) })).toThrow(
      /\[a\/x\] step "a\.s" declares effect "writes"; write "none", "read" or "write"/,
    );
  });

  it("rejects a required query parameter its query does not declare, and accepts a declared one", () => {
    const r = new StepRegistry();
    expect(() =>
      r.register(
        "a/x",
        "a",
        { s: pass },
        { s: { ...flat("s"), query: { locale: { type: "string" } }, requiredQuery: ["expectedUpdatedAt"] } },
      ),
    ).toThrow(
      /\[a\/x\] step "a\.s" declares the query parameter "expectedUpdatedAt" required, which its query does not declare/,
    );
    r.register(
      "a/y",
      "b",
      { s: pass },
      { s: { ...flat("s"), query: { expectedUpdatedAt: { type: "integer" } }, requiredQuery: ["expectedUpdatedAt"] } },
    );
  });

  it.each(["", "kept.fields", "keptFields?", 7])(
    "refuses requiredUnless %j, which names no context key",
    (requiredUnless) => {
      const r = new StepRegistry();
      const description = boundaryCast<StepDescription>(
        { ...flat("s"), input: { type: "object", required: ["title"] }, requiredUnless },
        "host",
      );
      expect(() => r.register("a/x", "a", { s: pass }, { s: description })).toThrow(
        /\[a\/x\] step "a\.s" declares requiredUnless .* which is no context key/,
      );
    },
  );

  it.each(["body", "payload", "requestId", "fail"])(
    "refuses requiredUnless %j, which every run may hold and so asks for no member",
    (requiredUnless) => {
      const r = new StepRegistry();
      const description = { ...flat("s"), input: { type: "object", required: ["title"] }, requiredUnless };
      expect(() => r.register("a/x", "a", { s: pass }, { s: description })).toThrow(
        /\[a\/x\] step "a\.s" declares requiredUnless ".*" which a run holds without a step having set it/,
      );
    },
  );

  it("refuses requiredUnless without an input whose members it could waive", () => {
    const r = new StepRegistry();
    expect(() => r.register("a/x", "a", { s: pass }, { s: { ...flat("s"), requiredUnless: "keptFields" } })).toThrow(
      /\[a\/x\] step "a\.s" declares requiredUnless "keptFields" without an input/,
    );
    r.register(
      "a/y",
      "b",
      { s: pass },
      { s: { ...flat("s"), input: { type: "object" }, requiredUnless: "keptFields" } },
    );
    expect(r.names()).toContain("b.s");
  });

  it("checks the effect of a factory description when it is built", () => {
    const r = new StepRegistry();
    const effectOf = (arg: string): StepDescription =>
      Object.assign(flat(arg), { effect: arg === PLACEHOLDER_ARG ? "none" : "delete" });
    r.register(
      "a/x",
      "a",
      { withArg: stepFactory((arg: string) => async (ctx: Context) => ok({ ...ctx, result: arg })) },
      { withArg: effectOf },
    );
    expect(() => r.resolve("a.withArg:pages", "pipelines/p")).toThrow(
      /\[a\/x\] step "a\.withArg:pages" declares effect "delete"/,
    );
  });

  it("checks the path grammar of a factory description when it is built", () => {
    const r = new StepRegistry();
    r.register(
      "a/x",
      "a",
      { withArg: stepFactory((arg: string) => async (ctx: Context) => ok({ ...ctx, result: arg })) },
      { withArg: (arg) => ({ summary: arg, reads: arg === PLACEHOLDER_ARG ? [] : [`payload.${arg}!`], writes: [] }) },
    );
    expect(() => r.resolve("a.withArg:pages", "pipelines/p")).toThrow(
      /\[a\/x\] step "a\.withArg:pages" declares an invalid read path "payload\.pages!"; use member names joined by dots/,
    );
  });

  it("checks the path grammar of a factory description for the placeholder argument at registration", () => {
    const r = new StepRegistry();
    const steps = { withArg: stepFactory((arg: string) => async (ctx: Context) => ok({ ...ctx, result: arg })) };
    expect(() =>
      r.register("a/x", "a", steps, { withArg: () => ({ summary: "s", reads: ["payload.id!"], writes: [] }) }),
    ).toThrow(/\[a\/x\] step "a\.withArg" declares an invalid read path "payload\.id!"/);
  });

  it("a factory describe() that throws for the placeholder argument is a boot error naming step and cause", () => {
    const r = new StepRegistry();
    const steps = { withArg: stepFactory((arg: string) => async (ctx: Context) => ok({ ...ctx, result: arg })) };
    const describe = (arg: string): StepDescription => {
      if (arg === PLACEHOLDER_ARG) throw new Error("needs a real argument");
      return flat(arg);
    };
    expect(() => r.register("a/x", "a", steps, { withArg: describe })).toThrow(
      /\[a\/x\] step "a\.withArg" describe\(\) threw for the placeholder argument "<arg>": needs a real argument/,
    );
    expect(r.has("a.withArg")).toBe(false);
  });
});
