import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Manifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step, StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps, ModuleWarningInput, StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { INDEX, LINK_LIMIT_ERROR, type LinkEntry } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const model: ContentModel = {
  types: {
    pages: { kind: "multi", fields: { title: "text", body: "json" } },
    blog: { kind: "multi", fields: { title: "text", body: "json" } },
  },
};

function fakeContent(): Content {
  const docs = new Map<string, Record<string, unknown>>();
  const notImplemented = () => Promise.reject(new Error("not needed"));
  return {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(type, id) {
      const row = id === undefined ? undefined : docs.get(id);
      return ok(row && row.type === type ? boundaryCast<ContentDocument>(row, "host") : null);
    },
    async list(type) {
      const all = boundaryCast<ContentDocument[]>(
        [...docs.values()].filter((r) => r.type === type),
        "host",
      );
      return ok({ items: all, total: all.length });
    },
    async create(type, data) {
      const id = randomUUID();
      const row = { id, type, createdAt: 1, updatedAt: 1, ...data };
      docs.set(id, row);
      return ok(row as ContentDocument);
    },
    set: notImplemented,
    update: notImplemented,
    remove: notImplemented,
    removeTranslation: notImplemented,
  };
}

async function boot(options: { config?: Record<string, unknown>; authz?: Authz } = {}) {
  const db = createFakePersistence();
  const content = fakeContent();
  const providers = new Map<string, unknown>([
    [CONTENT.name, content],
    [PERSISTENCE.name, db],
  ]);
  if (options.authz !== undefined) providers.set(AUTHZ.name, options.authz);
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
  const config = configSchema.parse(options.config ?? {});
  const instance = await module.setup(config, deps);
  return { instance, content, db };
}

function grantingAuthz(grants: Record<string, readonly string[]>, asked: string[] = []): Authz {
  return {
    async can(identity, permission) {
      asked.push(permission);
      return ok(grants[identity.id]?.includes(permission) ?? false);
    },
  };
}

const brokenRow = (fromType: string, fromId: string): Omit<LinkEntry, "id"> => ({
  url: `https://example.com/${fromType}/${fromId}`,
  fromType,
  fromId,
  field: "body",
  locale: "",
  ok: false,
  status: 404,
  error: null,
  checkedAt: 1,
});

async function seedBroken(db: ReturnType<typeof createFakePersistence>) {
  expectOk(
    await db.createMany<LinkEntry>(INDEX, [
      brokenRow("blog", "b1"),
      brokenRow("pages", "p1"),
      brokenRow("pages", "p2"),
    ]),
  );
}

const editor: Identity = { id: "editor", claims: {} };
const admin: Identity = { id: "admin", claims: {} };

function reportAs(identity: Identity | undefined, instance: unknown): Promise<RunResult> {
  const signIn: Step = async (ctx: Context) => ok(identity === undefined ? ctx : { ...ctx, identity });
  return runPipeline(
    definePipeline({ name: "test", steps: ["test.signIn", "links.report"] }),
    {},
    { modules: [{ module, instance }], steps: { "test.signIn": signIn }, writes: { "test.signIn": ["identity?"] } },
  );
}

const seed = (result: unknown): Record<string, Step | StepFactory> => ({
  "test.seed": async (ctx: Context) => ok({ ...ctx, result }),
});

function run(
  steps: string[],
  input: Record<string, unknown>,
  instance: unknown,
  extraSteps: Record<string, Step | StepFactory> = {},
): Promise<RunResult> {
  return runPipeline(definePipeline({ name: "test", steps }), input, {
    modules: [{ module, instance }],
    steps: extraSteps,
  });
}

describe("links/default module steps", () => {
  it("extract indexes the links of a created document", async () => {
    const { instance, content, db } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", body: { text: "see https://example.com/x" } }));
    const res = await run(["test.seed", "links.extract:pages"], {}, instance, seed({ id: page.id }));
    expect(res.status).toBe(200);
    const indexed = expectOk(await db.findMany<LinkEntry>(INDEX, { fromType: "pages", fromId: page.id }));
    expect(indexed.items).toEqual([
      expect.objectContaining({ url: "https://example.com/x", fromType: "pages", fromId: page.id, field: "body" }),
    ]);
  });

  it("unextract drops the indexed links of a document", async () => {
    const { instance, content, db } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", body: { text: "see https://example.com/x" } }));
    await run(["test.seed", "links.extract:pages"], {}, instance, seed({ id: page.id }));
    expect(
      expectOk(await db.findMany<LinkEntry>(INDEX, { fromType: "pages", fromId: page.id })).items.length,
    ).toBeGreaterThan(0);
    const res = await run(["links.unextract:pages"], { params: { id: page.id } }, instance);
    expect(res.status).toBe(200);
    expect(expectOk(await db.findMany<LinkEntry>(INDEX, { fromType: "pages", fromId: page.id })).items).toEqual([]);
  });

  it("check answers a summary when nothing is due", async () => {
    const { instance } = await boot();
    const res = await run(["links.check"], {}, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ urls: 0, checked: 0, broken: 0, skipped: 0 });
  });

  it("report lists broken links for a type", async () => {
    const { instance } = await boot();
    const res = await run(["links.report"], { query: { type: "pages" } }, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual([]);
  });

  it("report answers an unknown or prototype type with 400 VALIDATION", async () => {
    const { instance } = await boot();
    for (const type of ["nope", "constructor"]) {
      const res = await run(["links.report"], { query: { type } }, instance);
      expect(res.status, type).toBe(400);
      expect(res.code, type).toBe("VALIDATION");
      expect(res.error, type).toContain(`unknown type "${type}"`);
    }
  });

  it("rebuild recomputes the link index", async () => {
    const { instance, content } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", body: { text: "see https://example.com/x" } }));
    await run(["test.seed", "links.extract:pages"], {}, instance, seed({ id: page.id }));
    const res = await run(["links.rebuild"], {}, instance);
    expect(res.status).toBe(200);
  });

  it("indexes and rebuilds an entry stored with a U+0000 and an unpaired surrogate in its texts and in a member name", async () => {
    const { instance, content } = await boot();
    const page = expectOk(
      await content.create("pages", {
        title: "A\u0000",
        body: { "te\u0000xt\ud800": "see https://example.com/x\u0000y\ud800z" },
      }),
    );
    expect((await run(["test.seed", "links.extract:pages"], {}, instance, seed({ id: page.id }))).status).toBe(200);
    expect((await run(["links.rebuild"], {}, instance)).status).toBe(200);
  });

  it("rejects a non-string type query with 400 VALIDATION from the query schema", async () => {
    const { instance } = await boot();
    const res = await run(["links.report"], { query: { type: 5 } }, instance);
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
  });
});

describe("links/default: reportVerb", () => {
  it("keeps only the rows of collections the caller may <type>.<reportVerb>, asking once per collection", async () => {
    const asked: string[] = [];
    const { instance, db } = await boot({
      config: { reportVerb: "manage" },
      authz: grantingAuthz({ editor: ["pages.manage"] }, asked),
    });
    await seedBroken(db);
    const res = await reportAs(editor, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<LinkEntry[]>(res.result, "host").map((row) => `${row.fromType}/${row.fromId}`)).toEqual([
      "pages/p1",
      "pages/p2",
    ]);
    expect([...asked].sort()).toEqual(["blog.manage", "pages.manage"]);
  });

  it("keeps every row for a caller who may manage every collection", async () => {
    const { instance, db } = await boot({
      config: { reportVerb: "manage" },
      authz: grantingAuthz({ admin: ["pages.manage", "blog.manage"] }),
    });
    await seedBroken(db);
    const res = await reportAs(admin, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<LinkEntry[]>(res.result, "host")).toHaveLength(3);
  });

  it("leaves out the rows of a type the content model no longer has, so the scope speaks about every reported type", async () => {
    const { instance, db } = await boot({
      config: { reportVerb: "manage" },
      authz: grantingAuthz({ admin: ["pages.manage", "blog.manage", "retired.manage"] }),
    });
    await seedBroken(db);
    expectOk(await db.createOne<LinkEntry>(INDEX, brokenRow("retired", "r1")));
    const res = await reportAs(admin, instance);
    expect(boundaryCast<LinkEntry[]>(res.result, "host").map((row) => row.fromType)).toEqual([
      "blog",
      "pages",
      "pages",
    ]);
    expect((await scopeAs(admin, instance)).result).toEqual({ filtered: false, unchecked: 0, lastCheckedAt: 1 });
  });

  it("keeps no row without an identity", async () => {
    const { instance, db } = await boot({ config: { reportVerb: "manage" }, authz: grantingAuthz({}) });
    await seedBroken(db);
    const res = await reportAs(undefined, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual([]);
  });

  it("fails the step with the error of authz.can", async () => {
    const authz: Authz = { can: async () => err(failure("TRANSIENT", "authz store busy")) };
    const { instance, db } = await boot({ config: { reportVerb: "manage" }, authz });
    await seedBroken(db);
    const res = await reportAs(editor, instance);
    expect(res.code).toBe("TRANSIENT");
    expect(res.error).toContain("authz store busy");
  });

  it("without reportVerb reports every row and asks nothing, even with an authz module", async () => {
    const asked: string[] = [];
    const { instance, db } = await boot({ authz: grantingAuthz({}, asked) });
    await seedBroken(db);
    const res = await reportAs(editor, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<LinkEntry[]>(res.result, "host")).toHaveLength(3);
    expect(asked).toEqual([]);
  });

  it("refuses setup with reportVerb but no authz module", async () => {
    await expect(boot({ config: { reportVerb: "manage" } })).rejects.toThrow(/reportVerb.*authz@1/);
  });

  it("accepts a plain verb and refuses one that is empty, holds a dot or a wildcard", () => {
    expect(configSchema.safeParse({ reportVerb: "manage" }).success).toBe(true);
    for (const reportVerb of ["", "pages.manage", "*"])
      expect(configSchema.safeParse({ reportVerb }).success, reportVerb).toBe(false);
  });

  it("describes the report as reading the identity only with reportVerb", async () => {
    const reportReads = async (options: Parameters<typeof boot>[0]) => {
      const { instance } = await boot(options);
      return boundaryCast<Record<string, StepDescription>>(module.describe!(instance), "host").report?.reads;
    };
    expect(await reportReads({ config: { reportVerb: "manage" }, authz: grantingAuthz({}) })).toEqual(["identity?"]);
    expect(await reportReads({ authz: grantingAuthz({}) })).toEqual([]);
    expect(await reportReads({})).toEqual([]);
  });
});

function scopeAs(identity: Identity | undefined, instance: unknown): Promise<RunResult> {
  const signIn: Step = async (ctx: Context) => ok(identity === undefined ? ctx : { ...ctx, identity });
  return runPipeline(
    definePipeline({ name: "test", steps: ["test.signIn", "links.reportScope"] }),
    {},
    { modules: [{ module, instance }], steps: { "test.signIn": signIn }, writes: { "test.signIn": ["identity?"] } },
  );
}

describe("links/default: reportScope", () => {
  const verb = { reportVerb: "manage" };

  it("answers filtered when the caller may not <reportVerb> one of the collections, even with no row indexed", async () => {
    const asked: string[] = [];
    const { instance } = await boot({ config: verb, authz: grantingAuthz({}, asked) });
    const res = await scopeAs(editor, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ filtered: true, unchecked: 0, lastCheckedAt: null });
    expect([...asked].sort()).toEqual(["blog.manage", "pages.manage"]);
  });

  it("answers filtered for a right on some collections, whichever the model declares first", async () => {
    for (const granted of ["pages.manage", "blog.manage"]) {
      const { instance } = await boot({ config: verb, authz: grantingAuthz({ editor: [granted] }) });
      expect((await scopeAs(editor, instance)).result, granted).toEqual({
        filtered: true,
        unchecked: 0,
        lastCheckedAt: null,
      });
    }
  });

  it("answers unfiltered when the caller may <reportVerb> every collection", async () => {
    const { instance } = await boot({ config: verb, authz: grantingAuthz({ admin: ["pages.manage", "blog.manage"] }) });
    expect((await scopeAs(admin, instance)).result).toEqual({ filtered: false, unchecked: 0, lastCheckedAt: null });
  });

  it("answers filtered without an identity", async () => {
    const { instance } = await boot({ config: verb, authz: grantingAuthz({}) });
    expect((await scopeAs(undefined, instance)).result).toEqual({ filtered: true, unchecked: 0, lastCheckedAt: null });
  });

  it("answers unfiltered without reportVerb and asks nothing", async () => {
    const asked: string[] = [];
    const { instance } = await boot({ authz: grantingAuthz({}, asked) });
    expect((await scopeAs(editor, instance)).result).toEqual({ filtered: false, unchecked: 0, lastCheckedAt: null });
    expect(asked).toEqual([]);
  });

  const row = (fromType: string, checkedAt: number | null, extra: Partial<LinkEntry> = {}): Omit<LinkEntry, "id"> => ({
    ...brokenRow(fromType, "d1"),
    ok: checkedAt === null ? null : true,
    status: checkedAt === null ? null : 200,
    checkedAt,
    ...extra,
  });

  const seedStates = async (db: ReturnType<typeof createFakePersistence>) => {
    expectOk(
      await db.createMany<LinkEntry>(INDEX, [
        row("pages", null),
        row("pages", null),
        row("pages", 5),
        row("pages", 7, { ok: false, status: null, error: "timeout after 10000ms" }),
        row("pages", null, { ok: false, error: LINK_LIMIT_ERROR }),
        row("blog", null),
        row("blog", 9),
        row("gone", null),
        row("gone", 20),
      ]),
    );
  };

  it("counts the links no check has seen yet and answers when a link was last checked", async () => {
    const { instance, db } = await boot();
    await seedStates(db);
    expect((await scopeAs(editor, instance)).result).toEqual({ filtered: false, unchecked: 3, lastCheckedAt: 9 });
  });

  it("counts only the collections the caller may <reportVerb>", async () => {
    const authz = grantingAuthz({ editor: ["pages.manage"], admin: ["pages.manage", "blog.manage"] });
    const { instance, db } = await boot({ config: verb, authz });
    await seedStates(db);
    expect((await scopeAs(editor, instance)).result).toEqual({ filtered: true, unchecked: 2, lastCheckedAt: 7 });
    expect((await scopeAs(admin, instance)).result).toEqual({ filtered: false, unchecked: 3, lastCheckedAt: 9 });
    expect((await scopeAs(undefined, instance)).result).toEqual({ filtered: true, unchecked: 0, lastCheckedAt: null });
  });

  it.each(["count", "findMany"] as const)("fails the step when the index cannot be read by %s", async (method) => {
    const { instance, db } = await boot();
    db[method] = async () => err(failure("TRANSIENT", "index busy"));
    const res = await scopeAs(editor, instance);
    expect(res.code).toBe("TRANSIENT");
    expect(res.error).toContain("index busy");
  });

  it("fails the step with the error of authz.can", async () => {
    const authz: Authz = { can: async () => err(failure("TRANSIENT", "authz store busy")) };
    const { instance } = await boot({ config: verb, authz });
    const res = await scopeAs(editor, instance);
    expect(res.code).toBe("TRANSIENT");
    expect(res.error).toContain("authz store busy");
  });

  it("describes the step as a read that takes the identity only with reportVerb", async () => {
    const scope = async (options: Parameters<typeof boot>[0]) => {
      const { instance } = await boot(options);
      return boundaryCast<Record<string, StepDescription>>(module.describe!(instance), "host").reportScope;
    };
    expect(await scope({ config: verb, authz: grantingAuthz({}) })).toMatchObject({
      effect: "read",
      reads: ["identity?"],
      writes: ["result"],
      atomicSafe: true,
    });
    expect((await scope({}))?.reads).toEqual([]);
  });
});

describe("links/default: atomicSafe is pinned", () => {
  it("matches the shipped table", async () => {
    const { instance } = await boot();
    const describeMap = boundaryCast<Record<string, StepDescription | ((arg: string) => StepDescription)>>(
      module.describe!(instance),
      "host",
    );
    const expected: Record<string, boolean> = {
      extract: true,
      unextract: true,
      report: true,
      reportScope: true,
      check: false,
      rebuild: false,
    };
    for (const [name, expect_] of Object.entries(expected)) {
      const description = describeMap[name];
      const resolved = typeof description === "function" ? description("x") : description;
      expect(resolved?.atomicSafe === true, `${name}.atomicSafe`).toBe(expect_);
    }
  });
});

function writeManifest(pipelines: Record<string, Array<[string, number?]>>): Manifest {
  const descriptions: Record<string, Partial<StepDescription>> = {
    "content.create": { writes: ["result"], input: { type: "object" } },
    "content.update": { writes: ["result"], input: { type: "object" } },
    "content.set": { writes: ["result"], input: { type: "object" } },
    "content.remove": { writes: ["result"], errors: { 400: "missing id" } },
    "content.removeTranslation": { writes: ["result"], errors: { 409: "last translation" } },
  };
  const stepOf = ([spec, atomic]: [string, number?]) => {
    const name = spec.split(":")[0] ?? spec;
    const description = { effect: "write", summary: name, reads: [], writes: [], ...descriptions[name] };
    return {
      spec,
      name,
      module: name.startsWith("content.") ? "content/default" : `${name.split(".")[0] ?? ""}/default`,
      description,
      ...(atomic === undefined ? {} : { atomic }),
    };
  };
  return boundaryCast<Manifest>(
    {
      core: { version: "0.0.0" },
      contracts: [],
      modules: [{ name: "content/default", provides: ["content@1"] }],
      steps: [],
      pipelines: Object.entries(pipelines).map(([name, steps]) => ({ name, steps: steps.map(stepOf) })),
      triggers: { http: [], events: [], crons: [] },
      warnings: [],
    },
    "json",
  );
}

function attachWarnings(manifest: Manifest): ModuleWarningInput[] {
  const warnings: ModuleWarningInput[] = [];
  module.attach?.(boundaryCast<Parameters<NonNullable<typeof module.attach>>[0]>({}, "host"), {
    describe: () => manifest,
    observe: () => () => {},
    health: () => ({ ok: true, restartRequired: false, modules: [] }),
    warn: (warning) => warnings.push(warning),
  });
  return warnings;
}

describe("links/default: content writes without an extract step", () => {
  it("warns for a save of an extracted type without links.extract after it and for a delete without links.unextract", () => {
    const warnings = attachWarnings(
      writeManifest({
        createPage: [["content.create:pages"], ["links.extract:pages"]],
        updatePage: [["content.update:pages"]],
        deletePage: [["content.remove:pages"]],
        createNote: [["content.create:notes"]],
      }),
    );
    expect(warnings).toEqual([
      {
        check: "write-without-link-index",
        pipeline: "updatePage",
        message:
          'pipeline "updatePage" runs content.update:pages without links.extract:pages after it; the link index misses the links the save adds or removes until it is rebuilt',
        hint: "add links.extract:pages after content.update:pages",
      },
      {
        check: "write-without-link-index",
        pipeline: "deletePage",
        message:
          'pipeline "deletePage" runs content.remove:pages without links.unextract:pages; the link index keeps the links of a deleted document until it is rebuilt',
        hint: "add links.unextract:pages",
      },
    ]);
  });

  it("stays silent when every change of an extracted type keeps the index", () => {
    const warnings = attachWarnings(
      writeManifest({
        createPage: [
          ["content.create:pages", 1],
          ["links.extract:pages", 1],
        ],
        deletePage: [
          ["links.unextract:pages", 1],
          ["content.remove:pages", 1],
        ],
        deletePageTranslation: [
          ["content.removeTranslation:pages", 1],
          ["links.extract:pages", 1],
        ],
      }),
    );
    expect(warnings).toEqual([]);
  });
});
