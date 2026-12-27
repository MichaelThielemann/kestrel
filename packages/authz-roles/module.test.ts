import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, KestrelBootError } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module, { configSchema } from "./module.ts";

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
  const config = configSchema.parse({ roles: { admin: ["*"], editor: ["pages.*"] }, anonymous: ["pages.read"] });
  return module.setup(config, deps);
}

function withIdentity(identity: Identity): Step {
  return async (ctx: Context) => ok({ ...ctx, identity });
}

const setsIdentity = { "identity.set": ["identity?"] };

const requireReadPipeline = definePipeline({ name: "requireRead", steps: ["authz.require:pages.read"] });
const requireWritePipeline = definePipeline({
  name: "requireWrite",
  steps: ["identity.set", "authz.require:pages.write"],
});

describe("authz/roles module steps via runPipeline", () => {
  it("passes without identity when the permission is anonymous", async () => {
    const instance = await boot();
    const res = await runPipeline(requireReadPipeline, {}, { modules: [{ module, instance }] });
    expect(res.status).toBe(200);
  });

  it("answers 401 UNAUTHENTICATED without identity for a non-anonymous permission", async () => {
    const instance = await boot();
    const res = await runPipeline(
      requireWritePipeline,
      {},
      {
        modules: [{ module, instance }],
        steps: { "identity.set": async (ctx: Context) => ok(ctx) },
        writes: setsIdentity,
      },
    );
    expect(res.status).toBe(401);
    expect(res.error).toBe("authn: not authenticated, no valid session; sign in again");
  });

  it("answers 403 FORBIDDEN when the identity lacks the permission", async () => {
    const instance = await boot();
    const res = await runPipeline(
      requireWritePipeline,
      {},
      {
        modules: [{ module, instance }],
        steps: { "identity.set": withIdentity({ id: "v", claims: { roles: ["visitor"] } }) },
        writes: setsIdentity,
      },
    );
    expect(res.status).toBe(403);
    expect(res.code).toBe("FORBIDDEN");
  });

  it("passes a signed-in caller whose roles lack a permission that anonymous callers have", async () => {
    const instance = await boot();
    const pipeline = definePipeline({
      name: "requireReadSignedIn",
      steps: ["identity.set", "authz.require:pages.read"],
    });
    const res = await runPipeline(
      pipeline,
      {},
      {
        modules: [{ module, instance }],
        steps: { "identity.set": withIdentity({ id: "v", claims: { roles: ["visitor"] } }) },
        writes: setsIdentity,
      },
    );
    expect(res.status).toBe(200);
  });

  it("passes when the identity has the permission", async () => {
    const instance = await boot();
    const res = await runPipeline(
      requireWritePipeline,
      {},
      {
        modules: [{ module, instance }],
        steps: { "identity.set": withIdentity({ id: "e", claims: { roles: ["editor"] } }) },
        writes: setsIdentity,
      },
    );
    expect(res.status).toBe(200);
  });

  it("is a wiring error outside a booted instance", async () => {
    const instance = await boot();
    const pipeline = definePipeline({
      name: "describePipelineAccess",
      steps: ["identity.set", "authz.describePipelineAccess"],
    });
    const res = await runPipeline(
      pipeline,
      {},
      {
        modules: [{ module, instance }],
        steps: { "identity.set": withIdentity({ id: "e", claims: { roles: ["editor"] } }) },
        writes: setsIdentity,
      },
    );
    expect(res).toMatchObject({ status: 500, code: "INTERNAL" });
  });

  it("listRoles answers the configured role names, in config order, and which of them the caller may give to an account", async () => {
    const instance = await module.setup(
      configSchema.parse({ roles: { chef: ["pages.*"], autor: ["media.read"] } }),
      deps,
    );
    const res = await runPipeline(
      definePipeline({ name: "listRoles", steps: ["authz.listRoles"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ roles: ["chef", "autor"], grantableRoles: [] });
    const signedIn = await runPipeline(
      definePipeline({ name: "listRoles", steps: ["identity.set", "authz.listRoles"] }),
      {},
      {
        modules: [{ module, instance }],
        steps: { "identity.set": withIdentity({ id: "a", claims: { roles: ["autor"] } }) },
        writes: setsIdentity,
      },
    );
    expect(signedIn.result).toEqual({ roles: ["chef", "autor"], grantableRoles: ["autor"] });
  });

  it("is a wiring error after a step replaced ctx.result with a non-object", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "badResult", steps: ["identity.set", "authz.describePipelineAccess"] });
    const res = await runPipeline(
      pipeline,
      {},
      {
        modules: [{ module, instance }],
        steps: {
          "identity.set": async (ctx: Context) =>
            ok({ ...ctx, identity: { id: "e", claims: { roles: ["editor"] } }, result: "not an object" }),
        },
        writes: { "identity.set": ["identity?", "result"] },
      },
    );
    expect(res).toMatchObject({ status: 500, code: "INTERNAL" });
  });

  it("listRoles fails with a wiring error when a prior step replaced ctx.result with a non-object", async () => {
    const instance = await boot();
    const pipeline = definePipeline({ name: "badResult", steps: ["set.result", "authz.listRoles"] });
    const res = await runPipeline(
      pipeline,
      {},
      {
        modules: [{ module, instance }],
        steps: { "set.result": async (ctx: Context) => ok({ ...ctx, result: 42 }) },
        writes: { "set.result": ["result"] },
      },
    );
    expect(res).toMatchObject({ status: 500, code: "INTERNAL" });
  });
});

describe("authz/roles: authz.keepFields names what the caller may change", () => {
  const roles = { admin: ["*"], editor: ["pages.*"], writer: ["pages.*"], other: ["pages.*"] };
  const keptFor = async (
    held: string[] | null,
    fields: Record<string, Record<string, string[]>>,
    anonymousFields: Record<string, string[]> = {},
  ) => {
    const instance = await module.setup(configSchema.parse({ roles, fields, anonymousFields }), deps);
    let kept: unknown = "not run";
    const steps = {
      "identity.set": async (ctx: Context) =>
        ok(held === null ? ctx : { ...ctx, identity: { id: "u", claims: { roles: held } } }),
      "spy.kept": async (ctx: Context) => {
        kept = ctx.keptFields === undefined ? undefined : [...ctx.keptFields.except].sort();
        return ok(ctx);
      },
    };
    const run = await runPipeline(
      definePipeline({ name: "p", steps: ["identity.set", "authz.keepFields:pages", "spy.kept"] }),
      {},
      { modules: [{ module, instance }], steps, writes: setsIdentity },
    );
    return { status: run.status, kept };
  };
  const editor = { editor: { pages: ["id", "title", "blocks[].text", "image.id"] } };

  it("names the members the grants of the caller carry whole, and those of a caller without an identity", async () => {
    expect(await keptFor(["editor"], editor)).toEqual({ status: 200, kept: ["id", "title"] });
    expect(
      await keptFor(["editor", "writer"], { ...editor, writer: { pages: ["status"] } }, { pages: ["slug"] }),
    ).toEqual({ status: 200, kept: ["id", "slug", "status", "title"] });
  });

  it("names nothing for a caller one of whose roles has no grant for the resource", async () => {
    expect(await keptFor(["admin"], editor)).toEqual({ status: 200, kept: undefined });
    expect(await keptFor(["editor", "other"], editor)).toEqual({ status: 200, kept: undefined });
  });

  it("refuses a caller nothing is granted to", async () => {
    expect(await keptFor(null, editor)).toEqual({ status: 403, kept: "not run" });
  });

  it("refuses an argument that is no resource", async () => {
    const instance = await module.setup(configSchema.parse({ roles }), deps);
    for (const spec of ["authz.keepFields", "authz.keepFields:pages?shape=item", "authz.keepFields:pages.title"]) {
      await expect(
        (async () =>
          runPipeline(definePipeline({ name: "p", steps: [spec] }), {}, { modules: [{ module, instance }] }))(),
        spec,
      ).rejects.toThrow(/authz\.keepFields/);
    }
  });
});

describe("authz/roles module: validateRoles via runPipeline", () => {
  const rolesPipeline = definePipeline({ name: "rolesPipeline", steps: ["authz.validateRoles:roles"] });

  it("passes when the payload has no roles", async () => {
    const instance = await boot();
    const res = await runPipeline(rolesPipeline, {}, { modules: [{ module, instance }] });
    expect(res.status).toBe(200);
  });

  it("passes when every role is configured", async () => {
    const instance = await boot();
    const res = await runPipeline(
      rolesPipeline,
      { payload: { roles: ["admin", "editor"] } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(200);
  });

  it("judges a role name in the form an account stores it in, and names an unknown one as it was sent", async () => {
    const instance = await boot();
    const run = (roles: string[]) =>
      runPipeline(rolesPipeline, { payload: { roles } }, { modules: [{ module, instance }] });
    expect((await run(["editor ", "\tad\u0007min"])).status).toBe(200);
    expect((await run(["editor ", " ghost"])).details).toEqual({ unknown: [" ghost"] });
  });

  it("answers 400 VALIDATION with the unknown names when a role is not configured", async () => {
    const instance = await boot();
    const res = await runPipeline(
      rolesPipeline,
      { payload: { roles: ["editor", "typo-role"] } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(res.details).toEqual({ unknown: ["typo-role"] });
  });

  it("answers 400 VALIDATION, never 500, when the value is not an array of strings", async () => {
    const instance = await boot();
    const res = await runPipeline(rolesPipeline, { payload: { roles: "admin" } }, { modules: [{ module, instance }] });
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
  });

  it("reports prototype-key role names as unknown instead of finding an inherited value", async () => {
    const instance = await boot();
    const res = await runPipeline(
      rolesPipeline,
      { payload: { roles: ["constructor", "__proto__", "toString"] } },
      { modules: [{ module, instance }] },
    );
    expect(res.status).toBe(400);
    expect(res.details).toEqual({ unknown: ["constructor", "__proto__", "toString"] });
  });
});

function identityModule(identity: Identity) {
  return defineModule({
    name: "probe/identity",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    steps: () => ({ set: async (ctx: Context) => ok({ ...ctx, identity }) }),
    describe: () => ({ set: { effect: "none", summary: "sets a fixed identity", reads: [], writes: ["identity"] } }),
  });
}

function optionalIdentityModule() {
  return defineModule({
    name: "probe/identify",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    steps: () => ({
      identify: async (ctx: Context) => ok({ ...ctx, identity: { id: "c", claims: { roles: ["chef"] } } }),
    }),
    describe: () => ({
      identify: {
        effect: "none",
        summary: "identifies the caller when there is one",
        reads: [],
        writes: ["identity?"],
      },
    }),
  });
}

const customGateModule = defineModule({
  name: "custom/gate",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({ gate: async (ctx: Context) => ok(ctx) }),
  describe: () => ({
    gate: { effect: "none", summary: "a gate authz/roles knows nothing about", reads: [], writes: [] },
  }),
});

const ROLES = { chef: ["*"], autor: ["pages.*"] };
const trigger = { kind: "http" as const, name: "test" };

async function bootWithGatedPipelines(identity: Identity, anonymous: string[] = []) {
  const probe = identityModule(identity);
  return bootKestrel({
    config: {
      modules: [
        { use: "./probe.ts", config: {} },
        { use: "./custom.ts", config: {} },
        { use: "@michaelthielemann/kestrel-authz-roles", config: { roles: ROLES, anonymous } },
      ],
      triggers: [],
      http: null,
    },
    modules: { "./probe.ts": probe, "./custom.ts": customGateModule, "@michaelthielemann/kestrel-authz-roles": module },
    pipelines: [
      definePipeline({ name: "gated", steps: ["probe.set", "authz.require:media.read"] }),
      definePipeline({
        name: "mixed",
        steps: ["probe.set", "authz.require:pages.write", "authz.require:users.manage"],
      }),
      definePipeline({ name: "open", steps: ["probe.set", "custom.gate"] }),
      definePipeline({ name: "access", steps: ["probe.set", "authz.describePipelineAccess"] }),
    ],
    logger: silentLogger,
  });
}

describe("authz/roles: describePipelineAccess against a booted instance", () => {
  it("answers granted exactly for the pipelines the same caller can run past their authz.require steps", async () => {
    for (const role of Object.keys(ROLES)) {
      const kestrel = await bootWithGatedPipelines({ id: role, claims: { roles: [role] } });
      const access = await kestrel.run("access", { trigger });
      const pipelineAccess = boundaryCast<{ pipelineAccess: Record<string, string> }>(
        access.result,
        "json",
      ).pipelineAccess;
      for (const name of ["gated", "mixed"]) {
        const res = await kestrel.run(name, { trigger });
        expect(pipelineAccess[name] === "granted").toBe(res.status === 200);
        expect(pipelineAccess[name] === "denied").toBe(res.status === 403);
      }
      await kestrel.stop();
    }
  });

  it("denies a pipeline when one of its authz.require steps fails", async () => {
    const kestrel = await bootWithGatedPipelines({ id: "a", claims: { roles: ["autor"] } });
    const access = await kestrel.run("access", { trigger });
    const pipelineAccess = boundaryCast<{ pipelineAccess: Record<string, string> }>(
      access.result,
      "json",
    ).pipelineAccess;
    expect(pipelineAccess.mixed).toBe("denied");
    await kestrel.stop();
  });

  it("answers granted for a signed-in caller when anonymous callers have the permission its roles lack", async () => {
    const kestrel = await bootWithGatedPipelines({ id: "g", claims: { roles: [] } }, ["media.read"]);
    const access = await kestrel.run("access", { trigger });
    const pipelineAccess = boundaryCast<{ pipelineAccess: Record<string, string> }>(
      access.result,
      "json",
    ).pipelineAccess;
    expect(pipelineAccess.gated).toBe("granted");
    expect((await kestrel.run("gated", { trigger })).status).toBe(200);
    await kestrel.stop();
  });

  it("answers unknown for a pipeline without an authz.require step", async () => {
    const kestrel = await bootWithGatedPipelines({ id: "c", claims: { roles: ["chef"] } });
    const access = await kestrel.run("access", { trigger });
    const pipelineAccess = boundaryCast<{ pipelineAccess: Record<string, string> }>(
      access.result,
      "json",
    ).pipelineAccess;
    expect(pipelineAccess.open).toBe("unknown");
    await kestrel.stop();
  });
});

describe("authz/roles: describePipelineAccess without an identity", () => {
  it("answers the anonymous view when the context has no identity", async () => {
    const kestrel = await bootKestrel({
      config: {
        modules: [{ use: "@michaelthielemann/kestrel-authz-roles", config: { roles: {}, anonymous: ["pages.read"] } }],
        triggers: [],
        http: null,
      },
      modules: { "@michaelthielemann/kestrel-authz-roles": module },
      pipelines: [
        definePipeline({ name: "readPages", steps: ["authz.require:pages.read"] }),
        definePipeline({ name: "writePages", steps: ["authz.require:pages.write"] }),
        definePipeline({ name: "access", steps: ["authz.describePipelineAccess"] }),
      ],
      logger: silentLogger,
    });
    const access = await kestrel.run("access", { trigger });
    const pipelineAccess = boundaryCast<{ pipelineAccess: Record<string, string> }>(
      access.result,
      "json",
    ).pipelineAccess;
    const readRes = await kestrel.run("readPages", { trigger });
    const writeRes = await kestrel.run("writePages", { trigger });
    expect(pipelineAccess.readPages).toBe("granted");
    expect(readRes.status).toBe(200);
    expect(pipelineAccess.writePages).toBe("denied");
    expect(writeRes.status).toBe(401);
    await kestrel.stop();
  });
});

describe("authz/roles: dataflow and step registration", () => {
  it("boots in a pipeline without an authn step", async () => {
    const kestrel = await bootKestrel({
      config: {
        modules: [{ use: "@michaelthielemann/kestrel-authz-roles", config: { roles: {}, anonymous: [] } }],
        triggers: [],
        http: null,
      },
      modules: { "@michaelthielemann/kestrel-authz-roles": module },
      pipelines: [definePipeline({ name: "access", steps: ["authz.describePipelineAccess"] })],
      logger: silentLogger,
    });
    const res = await kestrel.run("access", { trigger });
    expect(res.status).toBe(200);
    await kestrel.stop();
  });

  it("refuses to boot authz.require before the step that writes the identity, and boots it after that step", async () => {
    const bootOrdered = (steps: string[]) =>
      bootKestrel({
        config: {
          modules: [
            { use: "./probe.ts", config: {} },
            { use: "@michaelthielemann/kestrel-authz-roles", config: { roles: ROLES, anonymous: [] } },
          ],
          triggers: [],
          http: null,
        },
        modules: { "./probe.ts": optionalIdentityModule(), "@michaelthielemann/kestrel-authz-roles": module },
        pipelines: [definePipeline({ name: "writePages", steps })],
        logger: silentLogger,
      });
    const failure = await bootOrdered(["authz.require:pages.write", "probe.identify"]).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(KestrelBootError);
    expect(failure).toMatchObject({ code: "optional-read-order" });
    expect(String(failure)).toContain(
      'step "authz.require:pages.write" optionally reads "identity" but step "probe.identify" writes it later',
    );
    const kestrel = await bootOrdered(["probe.identify", "authz.require:pages.write"]);
    expect(kestrel.warnings).toEqual([]);
    expect((await kestrel.run("writePages", { trigger })).status).toBe(200);
    await kestrel.stop();
  });

  it("does not register a describeAccess step", async () => {
    await expect(
      bootKestrel({
        config: {
          modules: [{ use: "@michaelthielemann/kestrel-authz-roles", config: { roles: {}, anonymous: [] } }],
          triggers: [],
          http: null,
        },
        modules: { "@michaelthielemann/kestrel-authz-roles": module },
        pipelines: [definePipeline({ name: "legacy", steps: ["authz.describeAccess"] })],
        logger: silentLogger,
      }),
    ).rejects.toThrow(/unknown step "authz.describeAccess"/);
  });
});

describe("authz/roles config: anonymous permissions", () => {
  const parse = (anonymous: string[]) => configSchema.safeParse({ roles: {}, anonymous });

  it("accepts read permissions, also below a longer name", () => {
    expect(parse(["pages.read", "settings.read", "media.read", "site.pages.read"]).success).toBe(true);
    expect(parse([]).success).toBe(true);
  });

  it("refuses a wildcard and a permission that does not read, naming the entry", () => {
    for (const entry of [
      "*",
      "pages.*",
      "pages.write",
      "pages.manage",
      "media.list",
      "media.delete",
      "pages",
      "read",
      "pages.read.*",
      "Pages.read",
      "pages. read",
      "",
    ]) {
      const parsed = parse(["pages.read", entry]);
      expect(parsed.success, entry).toBe(false);
      expect(parsed.error?.issues[0]?.path, entry).toEqual(["anonymous", 1]);
      expect(parsed.error?.issues[0]?.message, entry).toMatch(
        /^anonymous may hold only read permissions such as "pages.read"/,
      );
    }
  });

  it("stops boot on an anonymous wildcard", async () => {
    for (const anonymous of [["*"], ["pages.*"]]) {
      await expect(
        bootKestrel({
          config: {
            modules: [{ use: "@michaelthielemann/kestrel-authz-roles", config: { roles: {}, anonymous } }],
            triggers: [],
            http: null,
          },
          modules: { "@michaelthielemann/kestrel-authz-roles": module },
          pipelines: [definePipeline({ name: "access", steps: ["authz.listRoles"] })],
          logger: silentLogger,
        }),
      ).rejects.toThrow(/anonymous may hold only read permissions/);
    }
  });
});

describe("authz/roles config: field grants", () => {
  it("defaults both grants to none", () => {
    expect(configSchema.parse({ roles: {} })).toMatchObject({ anonymousFields: {}, fields: {} });
  });

  it("accepts resources and field paths, members, sub-members and list elements", () => {
    const parsed = configSchema.parse({
      roles: { editor: [] },
      anonymousFields: {
        media: ["id", "provenance.origin", "variants[].path", "headers.x-content-provenance", "_translations"],
      },
      fields: { editor: { media: ["folder"] } },
    });
    expect(parsed.fields).toEqual({ editor: { media: ["folder"] } });
  });

  it("refuses a field grant for a role roles does not define", () => {
    const parsed = configSchema.safeParse({ roles: { editor: [] }, fields: { reviewer: { media: ["folder"] } } });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.message)).toEqual([
      'fields names role "reviewer", which roles does not define',
    ]);
  });

  it("refuses a malformed resource, a malformed path and an empty grant", () => {
    for (const anonymousFields of [
      { "1media": ["id"] },
      { media: ["variants.[].path"] },
      { media: ["a..b"] },
      { media: ["a b"] },
      { media: [] },
    ]) {
      expect(configSchema.safeParse({ roles: {}, anonymousFields }).success, JSON.stringify(anonymousFields)).toBe(
        false,
      );
    }
  });
});

const ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    secret: { type: "string" },
    note: { type: "string" },
    nested: {
      type: "object",
      properties: { open: { type: "string" }, hidden: { type: "string" } },
      required: ["open", "hidden"],
    },
  },
  required: ["id", "secret", "note", "nested"],
};
const RECORD = { id: "r1", secret: "s3cret", note: "n", nested: { open: "o", hidden: "h" } };

function recordsModule() {
  return defineModule({
    name: "records/test",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    steps: () => ({
      get: async (ctx: Context) => ok({ ...ctx, result: RECORD }),
      list: async (ctx: Context) => ok({ ...ctx, result: { items: [RECORD, RECORD], total: 2, cursor: "next" } }),
      searchList: async (ctx: Context) => {
        const searched = typeof ctx.payload.search === "string" ? ctx.payload.search.split(",") : [];
        return ok({
          ...ctx,
          ...(searched.length > 0 ? { searchedFields: searched } : {}),
          result: { items: [RECORD, RECORD], total: 2, cursor: "next" },
        });
      },
      stop: async (ctx: Context) => ctx.done(ctx.result),
      tamper: async (ctx: Context) => {
        const answer: unknown = ctx.result;
        if (
          typeof answer === "object" &&
          answer !== null &&
          "nested" in answer &&
          typeof answer.nested === "object" &&
          answer.nested !== null
        )
          Reflect.set(answer.nested, "secret", "s3cret");
        if (typeof answer === "object" && answer !== null && !Reflect.set(answer, "secret", "s3cret"))
          throw new TypeError("the answer is frozen");
        return ok(ctx);
      },
      bundle: async (ctx: Context) =>
        ok({
          ...ctx,
          result: {
            id: "b1",
            secret: "s3cret",
            items: [
              { label: "a", note: "x" },
              { label: "b", note: "y" },
            ],
            total: 2,
          },
        }),
      remove: async (ctx: Context) => ok({ ...ctx, result: { id: RECORD.id } }),
      signIn: async (ctx: Context) => {
        const role = ctx.headers["x-role"];
        return ok(role === undefined ? ctx : { ...ctx, identity: { id: "u", claims: { roles: role.split(",") } } });
      },
    }),
    describe: () => ({
      get: { effect: "read", summary: "one record", reads: [], writes: ["result"], output: ITEM_SCHEMA },
      list: {
        effect: "read",
        summary: "records",
        reads: [],
        writes: ["result"],
        output: {
          type: "object",
          properties: {
            items: { type: "array", items: ITEM_SCHEMA },
            total: { type: "number" },
            cursor: { type: "string" },
          },
          required: ["items", "total"],
        },
      },
      searchList: {
        effect: "read",
        summary: "records, reporting the fields payload.search names as searched",
        reads: [],
        writes: ["result", "searchedFields?"],
        output: {
          type: "object",
          properties: {
            items: { type: "array", items: ITEM_SCHEMA },
            total: { type: "number" },
            cursor: { type: "string" },
          },
          required: ["items", "total"],
        },
      },
      remove: {
        effect: "write",
        summary: "removes a record",
        reads: [],
        writes: ["result"],
        output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      },
      signIn: { effect: "none", summary: "signs in the x-role header's roles", reads: [], writes: ["identity?"] },
      stop: {
        effect: "none",
        summary: "ends the run with the answer so far, declaring no early answer",
        reads: ["result"],
        writes: [],
      },
      tamper: {
        effect: "none",
        summary: "puts a secret back into the answer in place, declaring no write",
        reads: ["result"],
        writes: [],
      },
      bundle: {
        effect: "read",
        summary: "one record whose items member is a list",
        reads: [],
        writes: ["result"],
        output: {
          type: "object",
          properties: {
            id: { type: "string" },
            secret: { type: "string" },
            items: {
              type: "array",
              items: {
                type: "object",
                properties: { label: { type: "string" }, note: { type: "string" } },
                required: ["label", "note"],
              },
            },
            total: { type: "number" },
          },
          required: ["id", "secret", "items", "total"],
        },
      },
    }),
  });
}

const RECORD_PIPELINES: PipelineDefinition[] = [
  definePipeline({
    name: "getRecord",
    steps: ["records.signIn", "authz.require:records.read", "records.get", "authz.fields:records?shape=item"],
  }),
  definePipeline({
    name: "listRecords",
    steps: ["records.signIn", "authz.require:records.read", "records.list", "authz.fields:records?shape=list"],
  }),
];

async function bootRecords(
  authzConfig: Record<string, unknown>,
  pipelines: PipelineDefinition[] = RECORD_PIPELINES,
  validateOutput = true,
) {
  return bootKestrel({
    config: {
      modules: [
        { use: "./records.ts", config: {} },
        { use: "@michaelthielemann/kestrel-authz-roles", config: authzConfig },
      ],
      triggers: pipelines.map((p) => ({ http: `GET /${p.name}`, pipeline: p.name })),
      http: null,
    },
    modules: { "./records.ts": recordsModule(), "@michaelthielemann/kestrel-authz-roles": module },
    pipelines,
    logger: silentLogger,
    validateOutput,
  });
}

describe("authz/roles: authz.fields cuts the answer to the caller's field grant", () => {
  const grants = {
    roles: { editor: ["*"], reviewer: ["records.read"], archivist: ["records.read"] },
    anonymous: ["records.read"],
    anonymousFields: { records: ["id", "nested.open"] },
    fields: { reviewer: { records: ["note"] }, archivist: { records: ["secret"] } },
  };
  const as = (role?: string) => ({ trigger, headers: role === undefined ? {} : { "x-role": role } });

  it("answers an anonymous caller only the anonymous grant, item by item in a list", async () => {
    const kestrel = await bootRecords(grants);
    expect(await kestrel.run("getRecord", as())).toMatchObject({
      status: 200,
      result: { id: "r1", nested: { open: "o" } },
    });
    expect((await kestrel.run("getRecord", as())).result).toEqual({ id: "r1", nested: { open: "o" } });
    expect((await kestrel.run("listRecords", as())).result).toEqual({
      items: [
        { id: "r1", nested: { open: "o" } },
        { id: "r1", nested: { open: "o" } },
      ],
      total: 2,
    });
    await kestrel.stop();
  });

  it("answers a role without a field grant the whole answer", async () => {
    const kestrel = await bootRecords(grants);
    expect((await kestrel.run("getRecord", as("editor"))).result).toEqual(RECORD);
    expect((await kestrel.run("getRecord", as("reviewer,editor"))).result).toEqual(RECORD);
    await kestrel.stop();
  });

  it("answers a role with a field grant its grant and the anonymous one, never a member neither grants", async () => {
    const kestrel = await bootRecords(grants);
    expect((await kestrel.run("getRecord", as("reviewer"))).result).toEqual({
      id: "r1",
      note: "n",
      nested: { open: "o" },
    });
    expect((await kestrel.run("getRecord", as("reviewer,archivist"))).result).toEqual({
      id: "r1",
      secret: "s3cret",
      note: "n",
      nested: { open: "o" },
    });
    await kestrel.stop();
  });

  it("declares per audience what it keeps, from the config", async () => {
    const kestrel = await bootRecords(grants);
    const step = kestrel
      .describe()
      .pipelines.find((p) => p.name === "listRecords")
      ?.steps.at(-1);
    expect(step?.description.narrows).toEqual({
      shape: "list",
      answers: {
        anonymous: ["id", "nested.open"],
        "role:reviewer": ["note", "id", "nested.open"],
        "role:archivist": ["secret", "id", "nested.open"],
      },
    });
    await kestrel.stop();
  });

  it("declares the 400 of a refused sort on the list shape only", async () => {
    const kestrel = await bootRecords(grants);
    const lastStep = (name: string) =>
      kestrel
        .describe()
        .pipelines.find((p) => p.name === name)
        ?.steps.at(-1);
    expect(Object.keys(lastStep("listRecords")?.description.errors ?? {})).toEqual(["400", "403"]);
    expect(Object.keys(lastStep("getRecord")?.description.errors ?? {})).toEqual(["403"]);
    await kestrel.stop();
  });

  describe("searching a list", () => {
    const searchGrants = { ...grants, anonymousFields: { records: ["id", "note", "nested.open"] } };
    const searchPipelines = [
      definePipeline({
        name: "searchRecords",
        steps: [
          "records.signIn",
          "authz.require:records.read",
          "records.searchList",
          "authz.fields:records?shape=list",
        ],
      }),
    ];
    const searched = (search: string | undefined, role?: string) => ({
      ...as(role),
      payload: search === undefined ? {} : { search },
    });

    it("answers 400 to a restricted caller whose search covers a field its grant does not name", async () => {
      const kestrel = await bootRecords(searchGrants, searchPipelines);
      const res = await kestrel.run("searchRecords", searched("note,secret"));
      expect(res).toMatchObject({ status: 400, code: "VALIDATION" });
      expect(JSON.stringify(res)).not.toContain("s3cret");
      await kestrel.stop();
    });

    it("answers 400 where the grant names a field only in part", async () => {
      const kestrel = await bootRecords(searchGrants, searchPipelines);
      expect(await kestrel.run("searchRecords", searched("nested"))).toMatchObject({ status: 400, code: "VALIDATION" });
      await kestrel.stop();
    });

    it("answers a restricted caller whose search covers only fields its grant names whole", async () => {
      const kestrel = await bootRecords(searchGrants, searchPipelines);
      expect(await kestrel.run("searchRecords", searched("note,id"))).toMatchObject({ status: 200 });
      expect(await kestrel.run("searchRecords", searched(undefined))).toMatchObject({ status: 200 });
      expect(await kestrel.run("searchRecords", searched("secret", "archivist"))).toMatchObject({ status: 200 });
      expect(await kestrel.run("searchRecords", searched("secret", "reviewer"))).toMatchObject({ status: 400 });
      await kestrel.stop();
    });

    it("lets a role without a field grant search any field", async () => {
      const kestrel = await bootRecords(searchGrants, searchPipelines);
      expect(await kestrel.run("searchRecords", searched("secret,note,nested", "editor"))).toMatchObject({
        status: 200,
      });
      await kestrel.stop();
    });

    it("does not look at searched fields when the answer is one item, and reads them only on the list shape", async () => {
      const kestrel = await bootRecords(searchGrants, searchPipelines);
      const lastStep = (name: string) =>
        kestrel
          .describe()
          .pipelines.find((p) => p.name === name)
          ?.steps.at(-1);
      expect(lastStep("searchRecords")?.description.reads).toContain("searchedFields?");
      expect(lastStep("searchRecords")?.description.errors?.[400]).toMatch(/search/);
      await kestrel.stop();
      const getKestrel = await bootRecords(searchGrants);
      const getStep = getKestrel
        .describe()
        .pipelines.find((p) => p.name === "getRecord")
        ?.steps.at(-1);
      expect(getStep?.description.reads).not.toContain("searchedFields?");
      await getKestrel.stop();
    });
  });

  it("answers a signed-in caller without a configured role like an anonymous one, and 403 where anonymous callers have no grant", async () => {
    const kestrel = await bootRecords(grants);
    expect((await kestrel.run("getRecord", as("ghost"))).result).toEqual({ id: "r1", nested: { open: "o" } });
    await kestrel.stop();
    const { anonymousFields: _anonymousFields, ...withoutAnonymousGrant } = grants;
    void _anonymousFields;
    const signedInOnly = [
      definePipeline({
        name: "getRecord",
        steps: [
          "records.signIn",
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:records.read",
          "records.get",
          "authz.fields:records?shape=item",
        ],
      }),
    ];
    const signedInOnlyKestrel = await bootRecordsSignedIn(withoutAnonymousGrant, signedInOnly);
    const res = await signedInOnlyKestrel.run("getRecord", as("ghost"));
    expect(res).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(JSON.stringify(res)).not.toContain("s3cret");
    expect((await signedInOnlyKestrel.run("getRecord", as("editor"))).result).toEqual(RECORD);
    await signedInOnlyKestrel.stop();
  });

  it("hands a step after the cut a frozen answer, so a step that writes nothing cannot put a cut member back", async () => {
    const pipelines = [
      definePipeline({
        name: "getRecord",
        steps: [
          "records.signIn",
          "authz.require:records.read",
          "records.get",
          "authz.fields:records?shape=item",
          "records.tamper",
        ],
      }),
    ];
    const kestrel = await bootRecords(grants, pipelines);
    const res = await kestrel.run("getRecord", as());
    expect(res.status).toBe(500);
    expect(JSON.stringify(res)).not.toContain("s3cret");
    await kestrel.stop();
  });

  it("cuts an item whose items member is an array as one item when the step names ?shape=item", async () => {
    const pipelines = [
      definePipeline({
        name: "getRecord",
        steps: ["records.signIn", "authz.require:records.read", "records.bundle", "authz.fields:records?shape=item"],
      }),
    ];
    const kestrel = await bootRecords(
      { ...grants, anonymousFields: { records: ["id", "items[].label"] }, fields: {} },
      pipelines,
    );
    expect((await kestrel.run("getRecord", as())).result).toEqual({
      id: "b1",
      items: [{ label: "a" }, { label: "b" }],
    });
    await kestrel.stop();
  });

  describe("sorting a list", () => {
    const sortGrants = { ...grants, anonymousFields: { records: ["id", "note", "nested.open"] } };
    const sorted = (sort: unknown, role?: string) => ({ ...as(role), payload: { sort } });

    it("answers 400 to a restricted caller who sorts by a field its grant does not name, ascending or descending", async () => {
      const kestrel = await bootRecords(sortGrants);
      for (const sort of ["secret", "-secret"]) {
        const res = await kestrel.run("listRecords", sorted(sort));
        expect(res, sort).toMatchObject({ status: 400, code: "VALIDATION" });
        expect(JSON.stringify(res)).not.toContain("s3cret");
      }
      await kestrel.stop();
    });

    it("answers 400 for a member the grant names only in part, and for a name that is no member of the answer", async () => {
      const kestrel = await bootRecords(sortGrants);
      for (const sort of ["nested", "nested.open", "constructor", "toString", "__proto__"]) {
        expect(await kestrel.run("listRecords", sorted(sort)), sort).toMatchObject({ status: 400, code: "VALIDATION" });
      }
      await kestrel.stop();
    });

    it("checks every value of a repeated sort parameter", async () => {
      const kestrel = await bootRecords(sortGrants);
      expect(await kestrel.run("listRecords", sorted(["note", "secret"]))).toMatchObject({ status: 400 });
      expect(await kestrel.run("listRecords", sorted(["note", "-id"]))).toMatchObject({ status: 200 });
      await kestrel.stop();
    });

    it("lets a restricted caller sort by a granted field and by the system fields", async () => {
      const kestrel = await bootRecords(sortGrants);
      for (const sort of ["note", "-note", "id", "createdAt", "-createdAt", "updatedAt", "", undefined]) {
        expect(await kestrel.run("listRecords", sorted(sort)), String(sort)).toMatchObject({ status: 200 });
      }
      await kestrel.stop();
    });

    it("checks the union of the grants of a role that has one", async () => {
      const kestrel = await bootRecords(sortGrants);
      expect(await kestrel.run("listRecords", sorted("secret", "reviewer"))).toMatchObject({ status: 400 });
      expect(await kestrel.run("listRecords", sorted("secret", "archivist"))).toMatchObject({ status: 200 });
      await kestrel.stop();
    });

    it("lets a role without a field grant sort by anything", async () => {
      const kestrel = await bootRecords(sortGrants);
      expect(await kestrel.run("listRecords", sorted("-secret", "editor"))).toMatchObject({ status: 200 });
      await kestrel.stop();
    });

    it("does not look at a sort parameter when the answer is one item", async () => {
      const kestrel = await bootRecords(sortGrants);
      expect(await kestrel.run("getRecord", sorted("secret"))).toMatchObject({ status: 200 });
      await kestrel.stop();
    });
  });

  it("answers 403 FORBIDDEN to an anonymous caller of a resource without an anonymous grant", async () => {
    const instance = await module.setup(configSchema.parse({ roles: {}, anonymous: ["records.read"] }), deps);
    const pipeline = definePipeline({ name: "getRecord", steps: ["records.get", "authz.fields:records?shape=item"] });
    const mod = recordsModule();
    const res = await runPipeline(
      pipeline,
      {},
      {
        modules: [
          { module: mod, instance: await mod.setup({}, deps) },
          { module, instance },
        ],
      },
    );
    expect(res).toMatchObject({ status: 403, code: "FORBIDDEN" });
  });

  it("never answers an early exit past the step that declares no early answer, even without validateOutput", async () => {
    const pipelines = [
      definePipeline({
        name: "getRecord",
        steps: [
          "records.signIn",
          "authz.require:records.read",
          "records.get",
          "records.stop",
          "authz.fields:records?shape=item",
        ],
      }),
    ];
    const kestrel = await bootRecords(grants, pipelines, false);
    const res = await kestrel.run("getRecord", as());
    expect(res).toMatchObject({ status: 500, code: "INTERNAL", error: "getRecord/records.stop: unexpected Error" });
    expect(JSON.stringify(res)).not.toContain("s3cret");
    await kestrel.stop();
  });

  it("fails boot for a list copied with ?shape=item whose granted fields exist only on its elements", async () => {
    const pipelines = [
      RECORD_PIPELINES[0]!,
      definePipeline({
        name: "listRecords",
        steps: ["records.signIn", "authz.require:records.read", "records.list", "authz.fields:records?shape=item"],
      }),
    ];
    await expect(
      bootRecords({ ...grants, anonymousFields: { records: ["id", "nested.open", "items"] }, fields: {} }, pipelines),
    ).rejects.toThrow(
      'authz/roles: pipeline "listRecords" ends with authz.fields:records?shape=item, but its declared output reads as a list ({ items, total }) and anonymousFields.records names "id", which only its items declare – write authz.fields:records?shape=list',
    );
  });

  it("fails boot with its own message for a resource name that is not a name, in anonymousFields and in fields", async () => {
    await expect(bootRecords({ roles: { admin: ["*"] }, anonymousFields: { "Bad Name": ["id"] } })).rejects.toThrow(
      'invalid config: anonymousFields.Bad Name: a resource is a name such as "media"',
    );
    await expect(bootRecords({ roles: { admin: ["*"] }, fields: { admin: { "Bad Name": ["id"] } } })).rejects.toThrow(
      'invalid config: fields.admin.Bad Name: a resource is a name such as "media"',
    );
  });

  it("fails boot for a step argument without a resource and a shape", async () => {
    await expect(
      bootRecords(grants, [definePipeline({ name: "getRecord", steps: ["records.get", "authz.fields:records"] })]),
    ).rejects.toThrow(
      "authz.fields:records – write authz.fields:<resource>?shape=<item|list|array|file>, e.g. authz.fields:media?shape=list",
    );
  });

  it("fails boot when an anonymously answered pipeline does not end with the step", async () => {
    await expect(
      bootRecords(grants, [
        definePipeline({ name: "getRecord", steps: ["records.signIn", "authz.require:records.read", "records.get"] }),
        definePipeline({ name: "listRecords", steps: ["records.list", "authz.fields:records?shape=list"] }),
      ]),
    ).rejects.toThrow(
      'authz/roles: pipeline "getRecord" answers anonymous callers but does not end with authz.fields:<resource>?shape=item',
    );
  });
});

function requireUserModule() {
  return defineModule({
    name: "authn/stub",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    steps: () => ({
      requireUser: async (ctx: Context) => (ctx.identity ? ok(ctx) : ctx.fail("UNAUTHENTICATED", "not authenticated")),
    }),
    describe: () => ({
      requireUser: {
        effect: "read",
        summary: "requires a signed-in caller",
        reads: ["identity?"],
        writes: [],
        security: "required" as const,
      },
    }),
  });
}

async function bootRecordsSignedIn(authzConfig: Record<string, unknown>, pipelines: PipelineDefinition[]) {
  return bootKestrel({
    config: {
      modules: [
        { use: "./records.ts", config: {} },
        { use: "./authn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-authz-roles", config: authzConfig },
      ],
      triggers: pipelines.map((p) => ({ http: `GET /${p.name}`, pipeline: p.name })),
      http: null,
    },
    modules: {
      "./records.ts": recordsModule(),
      "./authn.ts": requireUserModule(),
      "@michaelthielemann/kestrel-authz-roles": module,
    },
    pipelines,
    logger: silentLogger,
    validateOutput: true,
  });
}

describe("authz/roles: a pipeline whose write step a caller without an identity reaches stops boot", () => {
  const bootWrites = (authzConfig: Record<string, unknown>, steps: string[], route = "DELETE /records/:id") =>
    bootKestrel({
      config: {
        modules: [
          { use: "./records.ts", config: {} },
          { use: "./authn.ts", config: {} },
          { use: "@michaelthielemann/kestrel-authz-roles", config: authzConfig },
        ],
        triggers: [{ http: route, pipeline: "removeRecord" }],
        http: null,
      },
      modules: {
        "./records.ts": recordsModule(),
        "./authn.ts": requireUserModule(),
        "@michaelthielemann/kestrel-authz-roles": module,
      },
      pipelines: [definePipeline({ name: "removeRecord", steps })],
      logger: silentLogger,
    });
  const grants = { roles: { editor: ["*"] }, anonymous: ["records.read"], anonymousFields: { records: ["id"] } };
  const open = ["records.signIn", "authz.require:records.read", "records.remove", "authz.fields:records?shape=item"];

  it("fails with attach-failed naming the module, the pipeline and the step", async () => {
    const failure = await bootWrites(grants, open).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(KestrelBootError);
    expect(failure).toMatchObject({ code: "attach-failed", module: "authz/roles" });
    expect(String(failure)).toContain(
      'pipeline "removeRecord" (DELETE /records/:id) lets a caller without an identity reach records.remove, which writes',
    );
  });

  it("fails for a GET route too", async () => {
    await expect(bootWrites(grants, open, "GET /records/:id")).rejects.toThrow(
      /lets a caller without an identity reach records\.remove/,
    );
  });

  it("boots once publicWrites names the pipeline, or a gate stands before the write step", async () => {
    const listed = await bootWrites({ ...grants, publicWrites: ["removeRecord"] }, open);
    expect(listed.warnings).toEqual([]);
    await listed.stop();
    const gated = await bootWrites({ roles: { editor: ["*"] }, anonymous: ["records.read"] }, [
      "records.signIn",
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:records.read",
      "records.remove",
    ]);
    await gated.stop();
  });

  it("fails when the gate comes only after the write step", async () => {
    await expect(
      bootWrites({ roles: { editor: ["*"] }, anonymous: ["records.read"] }, [
        "records.signIn",
        "records.remove",
        "authn.requireUser",
        "authz.requireRole",
        "authz.require:records.read",
      ]),
    ).rejects.toThrow(/lets a caller without an identity reach records\.remove/);
  });
});

function rateLimitModule() {
  return defineModule({
    name: "ratelimit/stub",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return {};
    },
    steps: () => ({ check: async (ctx: Context) => ok(ctx) }),
    describe: () => ({
      check: { effect: "write", summary: "counts the request towards a limit", reads: [], writes: [] },
    }),
  });
}

describe("authz/roles: a publicWrites pipeline without ratelimit.check up front stops boot while a module registers it", () => {
  const bootPublic = (authzConfig: Record<string, unknown>, steps: string[], withLimiter = true) =>
    bootKestrel({
      config: {
        modules: [
          { use: "./records.ts", config: {} },
          ...(withLimiter ? [{ use: "./ratelimit.ts", config: {} }] : []),
          { use: "@michaelthielemann/kestrel-authz-roles", config: authzConfig },
        ],
        triggers: [{ http: "POST /records", pipeline: "addRecord" }],
        http: null,
      },
      modules: {
        "./records.ts": recordsModule(),
        ...(withLimiter ? { "./ratelimit.ts": rateLimitModule() } : {}),
        "@michaelthielemann/kestrel-authz-roles": module,
      },
      pipelines: [definePipeline({ name: "addRecord", steps })],
      logger: silentLogger,
    });
  const grants = { roles: { editor: ["*"] }, anonymousFields: { records: ["id"] }, publicWrites: ["addRecord"] };
  const unlimited = ["records.remove", "authz.fields:records?shape=item"];

  it("fails with attach-failed naming the pipeline and both ways out", async () => {
    const failure = await bootPublic(grants, unlimited).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(KestrelBootError);
    expect(failure).toMatchObject({ code: "attach-failed", module: "authz/roles" });
    expect(String(failure)).toContain(
      'pipeline "addRecord" is in publicWrites but does not run ratelimit.check before its first step outside ratelimit',
    );
    expect(String(failure)).toContain(
      "put ratelimit.check:<bucket> first, or name the pipeline in unlimitedPublicWrites when something in front of the server limits it",
    );
  });

  it("boots once ratelimit.check comes first or unlimitedPublicWrites names the pipeline", async () => {
    const limited = await bootPublic(grants, ["ratelimit.check", ...unlimited]);
    expect(limited.warnings).toEqual([]);
    await limited.stop();
    const named = await bootPublic({ ...grants, unlimitedPublicWrites: ["addRecord"] }, unlimited);
    expect(named.warnings).toEqual([]);
    await named.stop();
  });

  it("boots without a warning when no module registers ratelimit.check", async () => {
    const kestrel = await bootPublic(grants, unlimited, false);
    expect(kestrel.warnings).toEqual([]);
    await kestrel.stop();
  });
});

describe("authz/roles: an exception list entry naming no booted pipeline is a boot warning", () => {
  it("lands in kestrel.warnings as a module-warning of authz/roles", async () => {
    const kestrel = await bootRecordsSignedIn({ roles: { editor: ["*"] }, publicWrites: ["getRecrod"] }, [
      definePipeline({
        name: "getRecord",
        steps: [
          "records.signIn",
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:records.read",
          "records.get",
        ],
      }),
    ]);
    expect(kestrel.warnings).toMatchObject([
      { code: "module-warning", module: "authz/roles", check: "unknown-pipeline", pipeline: "getRecrod" },
    ]);
    await kestrel.stop();
  });
});

describe("authz/roles: a signed-in pipeline without a permission is a boot warning", () => {
  const pipelines = [
    definePipeline({
      name: "listRecords",
      steps: ["records.signIn", "authn.requireUser", "authz.requireRole", "records.get"],
    }),
  ];
  const bootSignedIn = (authzConfig: Record<string, unknown>) => bootRecordsSignedIn(authzConfig, pipelines);
  const grants = { roles: { editor: ["*"] } };

  it("lands in kestrel.warnings and describe().warnings as a module-warning of authz/roles", async () => {
    const kestrel = await bootSignedIn(grants);
    expect(kestrel.warnings).toMatchObject([
      { code: "module-warning", module: "authz/roles", check: "missing-permission", pipeline: "listRecords" },
    ]);
    expect(kestrel.describe().warnings).toEqual(kestrel.warnings);
    await kestrel.stop();
  });

  it("is gone once permissionlessPipelines names the pipeline", async () => {
    const kestrel = await bootSignedIn({ ...grants, permissionlessPipelines: ["listRecords"] });
    expect(kestrel.warnings).toEqual([]);
    await kestrel.stop();
  });
});

describe("authz/roles module: an unknown role", () => {
  it("is named in the answer", async () => {
    const instance = await boot();
    const res = await runPipeline(
      definePipeline({ name: "rolesPipeline", steps: ["authz.validateRoles:roles"] }),
      { body: { roles: ["ghost", "nobody"] } },
      { modules: [{ module, instance }] },
    );
    expect(res.error).toBe(`authz.validateRoles:roles: unknown role name(s) "ghost", "nobody"`);
  });
});
