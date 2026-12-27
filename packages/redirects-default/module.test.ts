import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module, { configSchema } from "./module.ts";
import { REDIRECT_RULE_REASONS } from "./rules.ts";

const rules = [
  { from: "/blog/*", to: "/artikel/$1" },
  { from: "/event", to: "/aktion", status: "302" },
];

function fakeContent(initial?: unknown): Content {
  const doc = (
    initial === undefined ? null : { id: "redirects", createdAt: 1, updatedAt: 1, rules: initial }
  ) as ContentDocument | null;
  const notImplemented = () => Promise.reject(new Error("not needed"));
  return {
    model: () => ({ types: {} }),
    validate: () => ({ ok: true, data: {} }),
    async get() {
      return ok(doc);
    },
    list: notImplemented,
    create: notImplemented,
    set: notImplemented,
    update: notImplemented,
    remove: notImplemented,
    removeTranslation: notImplemented,
  };
}

function fakeBlobs(): Blobstore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(k, data) {
      blobs.set(k, data);
      return ok();
    },
    async get(k) {
      return ok(blobs.get(k) ?? null);
    },
    async remove(k) {
      blobs.delete(k);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list() {
      return ok([]);
    },
  };
}

async function boot(initial?: unknown, overrides: Record<string, unknown> = {}) {
  const providers = new Map<string, unknown>([
    [CONTENT.name, fakeContent(initial)],
    [BLOBSTORE.name, fakeBlobs()],
    [PERSISTENCE.name, createFakePersistence()],
  ]);
  const deps: Deps = {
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
  const config = configSchema.parse({ prefix: "site/", ...overrides });
  const instance = await module.setup(config, deps);
  return { instance };
}

function run(steps: string[], input: Record<string, unknown>, instance: unknown): Promise<RunResult> {
  return runPipeline(definePipeline({ name: "test", steps }), input, { modules: [{ module, instance }] });
}

describe("redirects/default module steps", () => {
  it("validate names the list only where the request sent it, when the run must leave it as it is", async () => {
    const { instance } = await boot();
    const refused = (whole: boolean) =>
      runPipeline(
        definePipeline({ name: "test", steps: ["test.keep", "redirects.validate"] }),
        { body: { rules: [{ from: "/secret", to: "" }] } },
        {
          modules: [{ module, instance }],
          steps: {
            "test.keep": async (ctx: Context) =>
              ok({ ...ctx, keptFields: { except: ["title"], ...(whole ? { whole: true as const } : {}) } }),
          },
          writes: { "test.keep": ["keptFields"] },
        },
      );
    expect((await refused(false)).details).toMatchObject({ reason: "kept-field", fields: [{ field: "rules" }] });
    const stored = await refused(true);
    expect(stored).toMatchObject({ status: 400, details: { reason: "kept-invalid" } });
    expect(`${stored.error ?? ""} ${JSON.stringify(stored.details)}`).not.toMatch(/rules|secret/);
  });

  it("validate accepts good rules and rejects a bad row with the row number", async () => {
    const { instance } = await boot();
    const good = await run(["redirects.validate"], { body: { rules } }, instance);
    expect(good.status).toBe(200);
    const bad = await run(["redirects.validate"], { body: { rules: [{ from: "/a", to: "/b/$1" }] } }, instance);
    expect(bad.status).toBe(400);
    expect(bad.code).toBe("VALIDATION");
    expect(bad.details).toEqual({
      row: 1,
      field: "to",
      reason: "placeholder-out-of-range",
      fields: [{ field: "rules", path: "/rules/0/to", message: String(bad.error).replace(/^redirects: /, "") }],
    });
  });

  it("validate reports the reason, field and reserved prefix of a rejected rule", async () => {
    const { instance } = await boot();
    const res = await run(
      ["redirects.validate"],
      {
        body: {
          rules: [
            { from: "/ok", to: "/t" },
            { from: "/admin/x", to: "/team", status: "301" },
          ],
        },
      },
      instance,
    );
    expect(res).toMatchObject({
      status: 400,
      code: "VALIDATION",
      retryable: false,
      step: "redirects.validate",
      details: { row: 2, field: "from", reason: "reserved-path", path: "/admin" },
    });
    expect(res.error).toBe(
      'redirects: Row 2: "From" can match the reserved path /admin, which the application serves itself',
    );
  });

  it("validate refuses rules that redirect in a loop and names the loop", async () => {
    const { instance } = await boot();
    const res = await run(
      ["redirects.validate"],
      {
        body: {
          rules: [
            { from: "/loop-a", to: "/loop-b" },
            { from: "/loop-b", to: "/loop-a", status: "302" },
          ],
        },
      },
      instance,
    );
    expect(res).toMatchObject({
      status: 400,
      code: "VALIDATION",
      details: { row: 2, field: "to", reason: "redirect-loop", path: "/loop-a" },
    });
    expect(res.error).toBe(
      'redirects: Row 2: "To" /loop-a leads back to /loop-a, a redirect loop: /loop-a → /loop-b → /loop-a (rows 1, 2)',
    );
  });

  it("validate reports a status rejection against the status field", async () => {
    const { instance } = await boot();
    const res = await run(
      ["redirects.validate"],
      { body: { rules: [{ from: "/a", to: "/b", status: "303" }] } },
      instance,
    );
    expect(res.details).toEqual({
      row: 1,
      field: "status",
      reason: "invalid-status",
      fields: [{ field: "rules", path: "/rules/0/status", message: String(res.error).replace(/^redirects: /, "") }],
    });
  });

  it("validate reports a list-level rejection with its reason only", async () => {
    const { instance } = await boot();
    const rows = Array.from({ length: 1001 }, (_, i) => ({ from: `/old/${i}`, to: `/new/${i}` }));
    const res = await run(["redirects.validate"], { body: { rules: rows } }, instance);
    expect(res).toMatchObject({ status: 400, code: "VALIDATION", details: { reason: "too-many-rules" } });
  });

  it.each([
    [
      "only-slashes",
      [
        { from: "/a", to: "/b" },
        { from: "/c", to: "/ /" },
      ],
      { row: 2, field: "to" },
      "/entries/1/to",
    ],
    ["reserved-path", [{ from: "/admin/x", to: "/t" }], { row: 1, field: "from", path: "/admin" }, "/entries/0/from"],
    [
      "redirect-loop",
      [
        { from: "/loop-a", to: "/loop-b" },
        { from: "/loop-b", to: "/loop-a" },
      ],
      { row: 2, field: "to", path: "/loop-a" },
      "/entries/1/to",
    ],
    ["invalid-status", [{ from: "/a", to: "/b", status: "303" }], { row: 1, field: "status" }, "/entries/0/status"],
    [
      "too-many-rules",
      Array.from({ length: 1001 }, (_, i) => ({ from: `/old/${i}`, to: `/new/${i}` })),
      {},
      "/entries",
    ],
  ])("validate names the configured list and the place in it for %s", async (reason, entries, details, path) => {
    const { instance } = await boot(undefined, { field: "entries" });
    const res = await run(["redirects.validate"], { body: { entries } }, instance);
    expect(res.details).toEqual({
      ...details,
      reason,
      fields: [{ field: "entries", path, message: res.error?.replace(/^redirects: /, "") }],
    });
  });

  it("validate rejects a source under a reserved path, by default and as configured", async () => {
    const { instance } = await boot();
    for (const from of ["/admin", "/admin/login", "/api/x", "/media/a.png"]) {
      const res = await run(["redirects.validate"], { body: { rules: [{ from, to: "/b" }] } }, instance);
      expect(res, from).toMatchObject({
        status: 400,
        code: "VALIDATION",
        details: { row: 1, field: "from", reason: "reserved-path" },
      });
    }
    expect(
      (await run(["redirects.validate"], { body: { rules: [{ from: "/administration", to: "/b" }] } }, instance))
        .status,
    ).toBe(200);
    const custom = await boot(undefined, { reservedPaths: ["/shop"] });
    expect(
      (await run(["redirects.validate"], { body: { rules: [{ from: "/shop/cart", to: "/b" }] } }, custom.instance))
        .status,
    ).toBe(400);
    expect(
      (await run(["redirects.validate"], { body: { rules: [{ from: "/admin/x", to: "/b" }] } }, custom.instance))
        .status,
    ).toBe(200);
  });

  it("configures reservedPaths as a list of absolute path prefixes", () => {
    expect(configSchema.parse({}).reservedPaths).toEqual(["/admin", "/api", "/media"]);
    expect(configSchema.parse({ reservedPaths: [] }).reservedPaths).toEqual([]);
    for (const bad of ["admin", "/admin/", "/", ""])
      expect(() => configSchema.parse({ reservedPaths: [bad] }), bad).toThrow();
  });

  it("lookup ends the pipeline with a redirect on a hit, passes through otherwise", async () => {
    const { instance } = await boot(rules);
    const hit = await run(["redirects.lookup"], { params: { path: "blog/x" } }, instance);
    expect(hit.status).toBe(200);
    expect(hit.result).toEqual({ redirect: { to: "/artikel/x", status: 301 } });
    const miss = await run(["redirects.lookup"], { params: { path: "nope" } }, instance);
    expect(miss.status).toBe(200);
    expect(miss.result).toBeUndefined();
  });

  it("declares the hit as terminalOutput, whose status enum excludes a status like 303", async () => {
    const { instance } = await boot(rules);
    const description = module.describe!(instance).lookup;
    const schema = description.terminalOutput;
    expect(schema).toBeDefined();
    expect(validateSchema(schema ?? {}, { redirect: { to: "/artikel/x", status: 303 } })).not.toEqual([]);
    expect(validateSchema(schema ?? {}, { redirect: { to: "/artikel/x", status: 301 } })).toEqual([]);
  });

  it("declares every skipped rule with a required row and a reason from the closed list", async () => {
    const { instance } = await boot(rules);
    const schema = module.describe!(instance).export.extendsOutput ?? {};
    const output = (skippedRules: unknown[]) => ({ redirects: { rules: 0, skipped: [], skippedRules } });
    expect(
      validateSchema(schema, output([{ row: 2, field: "from", reason: "reserved-path", path: "/admin" }])),
    ).toEqual([]);
    expect(validateSchema(schema, output([{ row: 1001, reason: "too-many-rules" }]))).toEqual([]);
    expect(validateSchema(schema, output([{ row: 2, reason: "something-else" }]))).not.toEqual([]);
    expect(validateSchema(schema, output([{ reason: "blank" }]))).not.toEqual([]);
    for (const reason of REDIRECT_RULE_REASONS)
      expect(validateSchema(schema, output([{ row: 1, reason }]))).toEqual([]);
  });

  it("match answers the covering stored rule per path and the skipped rows", async () => {
    const { instance } = await boot([...rules, { from: "/admin/x", to: "/y" }]);
    const res = await run(
      ["redirects.match"],
      { body: { paths: ["/blog/a", "/event", "/nope", "/admin/x"] } },
      instance,
    );
    expect(res.status).toBe(200);
    expect(res.result).toEqual({
      matches: [
        { path: "/blog/a", rule: { row: 1, from: "/blog/*", to: "/artikel/$1", status: 301 } },
        { path: "/event", rule: { row: 2, from: "/event", to: "/aktion", status: 302 } },
        { path: "/nope", rule: null },
        { path: "/admin/x", rule: null },
      ],
      skippedRules: [{ row: 3, field: "from", reason: "reserved-path", path: "/admin" }],
    });
  });

  it("match tests the rules of the payload instead of the stored ones", async () => {
    const { instance } = await boot(rules);
    const res = await run(
      ["redirects.match"],
      { body: { paths: ["/blog/a", "/neu"], rules: [{ from: "/neu", to: "/n", status: 307 }] } },
      instance,
    );
    expect(res.result).toEqual({
      matches: [
        { path: "/blog/a", rule: null },
        { path: "/neu", rule: { row: 1, from: "/neu", to: "/n", status: 307 } },
      ],
      skippedRules: [],
    });
  });

  it("match refuses payload rules that are not a list with the reason of validate", async () => {
    const { instance } = await boot(rules);
    const res = await run(["redirects.match"], { body: { paths: ["/a"], rules: { from: "/a" } } }, instance);
    expect(res).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("match takes up to 1000 paths and refuses more", async () => {
    const { instance } = await boot(rules);
    const paths = (count: number) => Array.from({ length: count }, (_, i) => `/p/${i}`);
    expect((await run(["redirects.match"], { body: { paths: paths(1000) } }, instance)).status).toBe(200);
    const res = await run(["redirects.match"], { body: { paths: paths(1001) } }, instance);
    expect(res).toMatchObject({ status: 400, code: "VALIDATION", step: "redirects.match" });
    expect(res.error).toMatch(/\$\.paths more than maxItems 1000/);
  });

  it("match refuses more than 1000 paths itself when called without the schema check", async () => {
    const { instance } = await boot(rules);
    const steps = module.steps!(boundaryCast<Parameters<NonNullable<typeof module.steps>>[0]>(instance, "host"));
    const paths = (count: number) => Array.from({ length: count }, (_, i) => `/p/${i}`);
    const ctx = (count: number) =>
      createContext({ trigger: { kind: "http", name: "t" }, payload: { paths: paths(count) } });
    expectOk(await steps.match(ctx(1000)));
    expect(expectErr(await steps.match(ctx(1001)), "VALIDATION").message).toBe(
      "redirects: at most 1000 paths per call, got 1001",
    );
  });

  it("match refuses a missing or malformed path list", async () => {
    const { instance } = await boot(rules);
    for (const body of [{}, { paths: "/a" }, { paths: [1] }])
      expect((await run(["redirects.match"], { body }, instance)).status, JSON.stringify(body)).toBe(400);
  });

  it("coveredPaths answers which of result.paths a stored editor rule covers", async () => {
    const { instance } = await boot(rules);
    const steps = module.steps!(boundaryCast<Parameters<NonNullable<typeof module.steps>>[0]>(instance, "host"));
    const many = Array.from({ length: 1500 }, (_, i) => `/blog/${i}`);
    const context = createContext({ trigger: { kind: "event", name: "t" }, payload: {} });
    const covered = expectOk(
      await steps.coveredPaths({ ...context, result: { paths: ["/nope", "/event", ...many, "/admin/x"] } }),
    );
    expect(covered.result).toEqual({ paths: ["/event", ...many] });
  });

  it("coveredPaths prefers payload.paths, with the cap of match", async () => {
    const { instance } = await boot(rules);
    expect((await run(["redirects.coveredPaths"], { body: { paths: ["/event", "/nope"] } }, instance)).result).toEqual({
      paths: ["/event"],
    });
    const res = await run(
      ["redirects.coveredPaths"],
      { body: { paths: Array.from({ length: 1001 }, () => "/event") } },
      instance,
    );
    expect(res).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("coveredPaths refuses a run without paths", async () => {
    const { instance } = await boot(rules);
    expect((await run(["redirects.coveredPaths"], { body: {} }, instance)).status).toBe(400);
  });

  it("export writes the compiled list and reports the summary", async () => {
    const { instance } = await boot(rules);
    const res = await run(["redirects.export"], {}, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ redirects: { rules: 2, skipped: [], skippedRules: [] } });
  });

  it("render answers the compiled rule list", async () => {
    const { instance } = await boot(rules);
    const res = await run(["redirects.render"], {}, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<Array<{ status: number }>>(res.result, "json").map((r) => r.status)).toEqual([301, 302]);
  });

  it("rejects a rules field of the wrong type with 400 VALIDATION from the body schema", async () => {
    const { instance } = await boot();
    const res = await run(["redirects.validate"], { body: { rules: "nope" } }, instance);
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(res.details?.problems).toEqual([{ path: "$.rules", message: "expected array, got string" }]);
  });
});
