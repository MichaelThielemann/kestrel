import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type Authz } from "@michaelthielemann/kestrel-contracts/authz";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { MEDIA_VIEW } from "@michaelthielemann/kestrel-contracts/media-view";
import { MIGRATIONS } from "@michaelthielemann/kestrel-contracts/migrations";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { checkBoot, type Manifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step, StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps, ModuleWarningInput, StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { INDEX, type IndexEntry } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const model: ContentModel = {
  types: {
    pages: { kind: "multi", fields: { title: "text", hero: { type: "ref", to: "media" } } },
    blog: { kind: "multi", fields: { title: "text" } },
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

function depsWith(providers: Map<string, unknown>): Deps {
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

async function boot(options: { config?: Record<string, unknown>; authz?: Authz } = {}) {
  const db = createFakePersistence();
  const media = createFakeMedia();
  media.add({ id: "m1", contentType: "image/png", data: new Uint8Array([1]), filename: "a.png" });
  const content = fakeContent();
  const providers = new Map<string, unknown>([
    [CONTENT.name, content],
    [PERSISTENCE.name, db],
    [MEDIA.name, media],
  ]);
  if (options.authz !== undefined) providers.set(AUTHZ.name, options.authz);
  const deps = depsWith(providers);
  const config = configSchema.parse({
    targets: { media: { media: true }, pages: { content: "pages" } },
    ...options.config,
  });
  const instance = await module.setup(config, deps);
  return { instance, content, db, media };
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

describe("references/default module steps", () => {
  it("check passes when the referenced id exists and fails with DANGLING_REF otherwise", async () => {
    const { instance } = await boot();
    const good = await run(["references.check:pages"], { body: { hero: "m1" } }, instance);
    expect(good.status).toBe(200);
    const bad = await run(["references.check:pages"], { body: { hero: "nope" } }, instance);
    expect(bad.status).toBe(400);
    expect(bad.code).toBe("DANGLING_REF");
  });

  it("check names a field the run must leave as it is only where the request sent it", async () => {
    const { instance } = await boot();
    const refused = async (whole: boolean) => {
      const keep = {
        "test.keep": async (ctx: Context) =>
          ok({ ...ctx, keptFields: { except: ["title"], ...(whole ? { whole: true as const } : {}) } }),
      };
      return runPipeline(
        definePipeline({ name: "test", steps: ["test.keep", "references.check:pages"] }),
        { body: { hero: "nope" } },
        { modules: [{ module, instance }], steps: keep, writes: { "test.keep": ["keptFields"] } },
      );
    };
    expect((await refused(false)).details).toMatchObject({ reason: "kept-field", fields: [{ field: "hero" }] });
    const stored = await refused(true);
    expect(stored).toMatchObject({ status: 400, code: "VALIDATION", details: { reason: "kept-invalid" } });
    expect(`${stored.error ?? ""} ${JSON.stringify(stored.details)}`).not.toMatch(/hero|nope/);
  });

  it("index records the references of a document, referrers finds them", async () => {
    const { instance, content } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", hero: "m1" }));
    const indexed = await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }));
    expect(indexed.status).toBe(200);
    const referrers = await run(["references.referrers:media"], { params: { id: "m1" } }, instance);
    expect(referrers.status).toBe(200);
    expect(referrers.result).toEqual({
      referrers: [{ type: "pages", fields: ["hero"], id: page.id, via: "field", locales: [] }],
      total: 1,
      hidden: 0,
    });
  });

  it("referrersMany reports referrers per id from the query", async () => {
    const { instance, content } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", hero: "m1" }));
    await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }));
    const res = await run(["references.referrersMany:media"], { query: { ids: "m1" } }, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({
      referrers: { m1: [{ type: "pages", fields: ["hero"], id: page.id, via: "field", locales: [] }] },
      total: { m1: 1 },
      hidden: { m1: 0 },
    });
  });

  it("guard refuses while referenced; unindex then allows removal", async () => {
    const { instance, content } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", hero: "m1" }));
    await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }));
    const blocked = await run(["references.guard:media"], { params: { id: "m1" } }, instance);
    expect(blocked.status).toBe(409);
    expect(blocked.code).toBe("CONFLICT");
    const unindexed = await run(["references.unindex:pages"], { params: { id: page.id } }, instance);
    expect(unindexed.status).toBe(200);
    const allowed = await run(["references.guard:media"], { params: { id: "m1" } }, instance);
    expect(allowed.status).toBe(200);
  });

  it("guardAll refuses while any of result.ids is referenced", async () => {
    const { instance, content } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", hero: "m1" }));
    await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }));
    const res = await run(["test.seed", "references.guardAll:media"], {}, instance, seed({ ids: ["m1"] }));
    expect(res.status).toBe(409);
    expect(res.code).toBe("CONFLICT");
  });

  it("dropReferenced keeps the unreferenced ids in result.ids and adds each referenced id to result.skipped", async () => {
    const { instance, content, media } = await boot();
    media.add({ id: "m2", contentType: "image/png", data: new Uint8Array([2]), filename: "b.png" });
    const page = expectOk(await content.create("pages", { title: "A", hero: "m1" }));
    await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }));

    const res = await run(
      ["test.seed", "references.dropReferenced:media"],
      {},
      instance,
      seed({ ids: ["m1", "m2", "gone"], skipped: [{ id: "x", reason: "not_trashed" }], total: 3 }),
    );

    expect(res.status).toBe(200);
    expect(res.result).toEqual({
      ids: ["m2", "gone"],
      skipped: [
        { id: "x", reason: "not_trashed" },
        { id: "m1", reason: "referenced", total: 1 },
      ],
      total: 3,
    });
  });

  it("dropReferenced starts result.skipped when an earlier step left none and passes an empty selection on", async () => {
    const { instance, content } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", hero: "m1" }));
    await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }));

    const referenced = await run(["test.seed", "references.dropReferenced:media"], {}, instance, seed({ ids: ["m1"] }));
    expect(referenced.result).toEqual({ ids: [], skipped: [{ id: "m1", reason: "referenced", total: 1 }] });

    const empty = await run(["test.seed", "references.dropReferenced:media"], {}, instance, seed({ ids: [] }));
    expect(empty.result).toEqual({ ids: [], skipped: [] });
  });

  it("dropReferenced throws when the pipeline put no ids in result", async () => {
    const { instance } = await boot();
    const res = await run(["test.seed", "references.dropReferenced:media"], {}, instance, seed({ id: "m1" }));
    expect(res.status).toBe(500);
  });

  it("report answers an unknown or prototype target with 400 VALIDATION", async () => {
    const { instance } = await boot();
    for (const target of ["nope", "toString"]) {
      const res = await run(["references.report"], { query: { target } }, instance);
      expect(res.status, target).toBe(400);
      expect(res.code, target).toBe("VALIDATION");
      expect(res.error, target).toContain(`unknown target "${target}"`);
    }
  });

  it("scan and rebuild recompute the index, report lists broken references", async () => {
    const { instance, content, media } = await boot();
    const page = expectOk(await content.create("pages", { title: "A", hero: "m1" }));
    await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }));
    media.remove("m1");

    const scanned = await run(["references.scan"], {}, instance);
    expect(scanned.status).toBe(200);
    expect(scanned.result).toEqual({ checked: 1, broken: 1 });

    const reported = await run(["references.report"], { query: { target: "media" } }, instance);
    expect(reported.status).toBe(200);
    expect(boundaryCast<unknown[]>(reported.result, "json").length).toBe(1);

    const rebuilt = await run(["references.rebuild"], {}, instance);
    expect(rebuilt.status).toBe(200);
  });

  it("indexes and rebuilds an entry stored with a U+0000 and an unpaired surrogate in its reference", async () => {
    const { instance, content } = await boot();
    const page = expectOk(await content.create("pages", { title: "A\u0000", hero: "m1\u0000\ud800" }));
    expect((await run(["test.seed", "references.index:pages"], {}, instance, seed({ id: page.id }))).status).toBe(200);
    expect((await run(["references.rebuild"], {}, instance)).status).toBe(200);
  });

  it("rejects a non-string ids query with 400 VALIDATION from the query schema", async () => {
    const { instance } = await boot();
    const res = await run(["references.referrersMany:media"], { query: { ids: 5 } }, instance);
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
  });
});

describe("references/default: a media target", () => {
  it("accepts { media: true } next to content and collection targets, and nothing else", () => {
    expect(
      configSchema.safeParse({
        targets: { media: { media: true }, pages: { content: "pages" }, files: { collection: "file_rows" } },
      }).success,
    ).toBe(true);
    expect(configSchema.safeParse({ targets: { media: { media: false } } }).success).toBe(false);
    expect(configSchema.safeParse({ targets: { media: { media: true, collection: "file_rows" } } }).success).toBe(
      false,
    );
  });

  it("names the key of the target a value sets in a boot error, not the literal of the media target", async () => {
    const reasons = async (target: unknown): Promise<string[]> => {
      const input = {
        config: {
          modules: [{ use: "@michaelthielemann/kestrel-references-default", config: { targets: { page: target } } }],
          triggers: [],
        },
        modules: { "@michaelthielemann/kestrel-references-default": { ...module, requires: [] } },
        pipelines: [],
        logger: silentLogger,
      };
      return (await checkBoot(input, { setup: "all" })).errors
        .filter((error) => error.code === "invalid-module-config")
        .map((error) => error.reason);
    };
    expect(await reasons({ content: 5 })).toEqual(["invalid config: targets.page.content: invalid_type"]);
    expect(await reasons({ collection: 5 })).toEqual(["invalid config: targets.page.collection: invalid_type"]);
    expect(await reasons({ media: false })).toEqual(["invalid config: targets.page.media: invalid_value"]);
  });

  it("declares media@1, media-view@1, authz@1 and migrations@1 as optional and fails setup, naming the target, when a media target has no provider", async () => {
    expect(module.optional).toEqual([MEDIA, MEDIA_VIEW, AUTHZ, MIGRATIONS]);
    const deps = depsWith(
      new Map<string, unknown>([
        [CONTENT.name, fakeContent()],
        [PERSISTENCE.name, createFakePersistence()],
      ]),
    );
    const config = configSchema.parse({ targets: { media: { media: true } } });
    await expect(module.setup(config, deps)).rejects.toThrow(
      'references/default: target "media" reads media@1, but no module provides it',
    );
  });
});

function grantingAuthz(grants: Record<string, readonly string[]>, asked: string[] = []): Authz {
  return {
    async can(identity, permission) {
      asked.push(permission);
      return ok(grants[identity.id]?.includes(permission) ?? false);
    },
  };
}

const brokenRow = (fromType: string, fromId: string): Omit<IndexEntry, "id"> => ({
  fromType,
  fromId,
  field: "hero",
  locale: "",
  toTarget: "media",
  toId: "gone",
  via: "field",
  broken: true,
  checkedAt: 1,
});

async function seedBroken(db: ReturnType<typeof createFakePersistence>) {
  expectOk(
    await db.createMany<IndexEntry>(INDEX, [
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
    definePipeline({ name: "test", steps: ["test.signIn", "references.report"] }),
    {},
    { modules: [{ module, instance }], steps: { "test.signIn": signIn }, writes: { "test.signIn": ["identity?"] } },
  );
}

describe("references/default: reportVerb", () => {
  it("keeps only the rows of collections the caller may <type>.<reportVerb>, asking once per collection", async () => {
    const asked: string[] = [];
    const { instance, db } = await boot({
      config: { reportVerb: "manage" },
      authz: grantingAuthz({ editor: ["pages.manage"] }, asked),
    });
    await seedBroken(db);
    const res = await reportAs(editor, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<IndexEntry[]>(res.result, "host").map((row) => `${row.fromType}/${row.fromId}`)).toEqual([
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
    expect(boundaryCast<IndexEntry[]>(res.result, "host")).toHaveLength(3);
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
    expect(boundaryCast<IndexEntry[]>(res.result, "host")).toHaveLength(3);
    expect(asked).toEqual([]);
  });

  it("refuses setup with reportVerb but no authz module", async () => {
    await expect(boot({ config: { reportVerb: "manage" } })).rejects.toThrow(/reportVerb.*authz@1/);
  });

  it("accepts a plain verb and refuses one that is empty, holds a dot or a wildcard", () => {
    const targets = { media: { media: true } };
    expect(configSchema.safeParse({ targets, reportVerb: "manage" }).success).toBe(true);
    for (const reportVerb of ["", "pages.manage", "*"])
      expect(configSchema.safeParse({ targets, reportVerb }).success, reportVerb).toBe(false);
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
    definePipeline({ name: "test", steps: ["test.signIn", "references.reportScope"] }),
    {},
    { modules: [{ module, instance }], steps: { "test.signIn": signIn }, writes: { "test.signIn": ["identity?"] } },
  );
}

describe("references/default: reportScope", () => {
  const verb = { reportVerb: "manage" };

  it("answers filtered when the caller may not <reportVerb> one of the collections, even with no row indexed", async () => {
    const asked: string[] = [];
    const { instance } = await boot({ config: verb, authz: grantingAuthz({}, asked) });
    const res = await scopeAs(editor, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ filtered: true });
    expect([...asked].sort()).toEqual(["blog.manage", "pages.manage"]);
  });

  it("answers filtered for a right on some collections, whichever the model declares first", async () => {
    for (const granted of ["pages.manage", "blog.manage"]) {
      const { instance } = await boot({ config: verb, authz: grantingAuthz({ editor: [granted] }) });
      expect((await scopeAs(editor, instance)).result, granted).toEqual({ filtered: true });
    }
  });

  it("answers unfiltered when the caller may <reportVerb> every collection", async () => {
    const { instance } = await boot({ config: verb, authz: grantingAuthz({ admin: ["pages.manage", "blog.manage"] }) });
    expect((await scopeAs(admin, instance)).result).toEqual({ filtered: false });
  });

  it("answers filtered without an identity", async () => {
    const { instance } = await boot({ config: verb, authz: grantingAuthz({}) });
    expect((await scopeAs(undefined, instance)).result).toEqual({ filtered: true });
  });

  it("answers unfiltered without reportVerb and asks nothing", async () => {
    const asked: string[] = [];
    const { instance } = await boot({ authz: grantingAuthz({}, asked) });
    expect((await scopeAs(editor, instance)).result).toEqual({ filtered: false });
    expect(asked).toEqual([]);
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

describe("references/default: atomicSafe is pinned", () => {
  it("matches the shipped table", async () => {
    const { instance } = await boot();
    const describeMap = boundaryCast<Record<string, StepDescription | ((arg: string) => StepDescription)>>(
      module.describe!(instance),
      "host",
    );
    const expected: Record<string, boolean> = {
      check: true,
      index: true,
      unindex: true,
      recheck: true,
      guard: true,
      referrers: true,
      referrersMany: true,
      report: true,
      reportScope: true,
      guardAll: false,
      dropReferenced: false,
      scan: false,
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

function attachWarnings(
  manifest: Manifest,
  refTypes: readonly string[] = [],
  { mediaTargets = [], seesTrash = true }: { mediaTargets?: readonly string[]; seesTrash?: boolean } = {},
): ModuleWarningInput[] {
  const warnings: ModuleWarningInput[] = [];
  module.attach?.(
    boundaryCast<Parameters<NonNullable<typeof module.attach>>[0]>({ refTypes, mediaTargets, seesTrash }, "host"),
    {
      describe: () => manifest,
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
      warn: (warning) => warnings.push(warning),
    },
  );
  return warnings;
}

describe("references/default: content writes without an index step", () => {
  it("warns for a save of an indexed type that runs no references.index after it", () => {
    const warnings = attachWarnings(
      writeManifest({
        createPage: [
          ["content.create:pages", 1],
          ["references.index:pages", 1],
        ],
        updatePage: [["references.index:pages"], ["content.update:pages"]],
        deletePage: [["content.remove:pages"]],
      }),
    );
    expect(warnings).toEqual([
      {
        check: "write-without-reference-index",
        pipeline: "updatePage",
        message:
          'pipeline "updatePage" runs content.update:pages without references.index:pages after it; the reference index keeps the references from before the save until it is rebuilt',
        hint: "add references.index:pages after content.update:pages",
      },
      {
        check: "write-without-reference-index",
        pipeline: "deletePage",
        message:
          'pipeline "deletePage" runs content.remove:pages without references.unindex:pages; the reference index keeps the references of a deleted document until it is rebuilt',
        hint: "add references.unindex:pages",
      },
    ]);
  });

  it("warns for a save of a type with ref fields that runs no references.check before it, also where no pipeline checks the type", () => {
    const steps: Record<string, Array<[string, number?]>> = {
      createPage: [
        ["references.check:pages", 1],
        ["content.create:pages", 1],
      ],
      setSettings: [["content.set:settings"], ["references.index:settings"]],
      createNote: [["content.create:notes"]],
    };
    expect(
      attachWarnings(writeManifest(steps), ["pages", "settings"]).filter(
        (warning) => warning.check !== "write-without-reference-index",
      ),
    ).toEqual([
      {
        check: "write-without-reference-check",
        pipeline: "setSettings",
        message:
          'pipeline "setSettings" runs content.set:settings without references.check:settings before it; a ref field stores any text, also one that is the id of no document',
        hint: "add references.check:settings before content.set:settings",
      },
    ]);
  });

  it("warns for a change of files that runs no references.recheck of the media target after it, and for a site without media-view@1", () => {
    const manifest = writeManifest({
      trashMedia: [["references.recheck:media"], ["media.trash"]],
      purgeMedia: [["media.purge"], ["references.recheck:media"]],
    });
    expect(attachWarnings(manifest, [], { mediaTargets: ["media"] })).toEqual([
      {
        check: "media-change-without-reference-recheck",
        pipeline: "trashMedia",
        message:
          'pipeline "trashMedia" runs media.trash without references.recheck:media after it; references to the files keep their old state in the report of missing targets until references.scan runs',
        hint: "add references.recheck:media after media.trash",
      },
    ]);
    expect(attachWarnings(writeManifest({}), [], { mediaTargets: ["media"], seesTrash: false })).toMatchObject([
      { check: "references-without-media-view" },
    ]);
    expect(attachWarnings(writeManifest({}), [], { seesTrash: false })).toEqual([]);
  });

  it("names the types of the content model that have a ref field", async () => {
    expect((await boot()).instance).toMatchObject({ refTypes: ["pages"] });
  });

  it("warns for a change and its index step outside one atomic group, and says what a stop between them leaves", () => {
    const manifest = writeManifest({
      setSettings: [["content.set:settings", 1], ["references.index:settings"]],
      updatePage: [
        ["content.update:pages", 1],
        ["references.index:pages", 1],
      ],
      deletePage: [["references.unindex:pages"], ["content.remove:pages", 1]],
    });
    const scoped = boundaryCast<Manifest>(
      {
        ...manifest,
        modules: [...manifest.modules, { name: "persistence/sqlite", provides: ["persistence@1"], atomicScope: true }],
      },
      "json",
    );
    expect(attachWarnings(scoped)).toEqual([
      {
        check: "reference-index-outside-atomic-group",
        pipeline: "setSettings",
        message:
          'pipeline "setSettings" does not run content.set:settings and references.index:settings in one atomic group; when the process ends between the two, the reference index lacks the references of the entry until it is rebuilt, and what only they use can be deleted as not used',
        hint: "put content.set:settings and references.index:settings into one { atomic: [...] } group",
      },
      expect.objectContaining({
        check: "reference-index-outside-atomic-group",
        pipeline: "deletePage",
        message: expect.stringContaining(
          "keeps the references of a deleted document, or lacks those of one that is still there",
        ) as unknown,
      }) as unknown,
    ]);
  });

  it("stays silent for settings indexed after the atomic group that stores them where no module provides an atomic scope", () => {
    const warnings = attachWarnings(
      writeManifest({
        setSettings: [
          ["authn.requireUser"],
          ["authz.require:settings.write"],
          ["content.set:settings", 1],
          ["site.indexMounts", 1],
          ["references.index:settings"],
          ["events.emit:settings.updated"],
        ],
        createPage: [
          ["content.create:pages", 1],
          ["references.index:pages", 1],
        ],
        deletePage: [
          ["references.unindex:pages", 1],
          ["content.remove:pages", 1],
        ],
        deletePageTranslation: [
          ["content.removeTranslation:pages", 1],
          ["references.index:pages", 1],
        ],
      }),
    );
    expect(warnings).toEqual([]);
  });
});

function attach(instance: unknown, manifest: Manifest): void {
  module.attach?.(boundaryCast<Parameters<NonNullable<typeof module.attach>>[0]>(instance, "host"), {
    describe: () => manifest,
    observe: () => () => {},
    health: () => ({ ok: true, restartRequired: false, modules: [] }),
  });
}

describe("references/default: what a referrer answer refuses", () => {
  async function referenced() {
    const booted = await boot();
    const page = expectOk(await booted.content.create("pages", { title: "A", hero: "m1" }));
    await run(["test.seed", "references.index:pages"], {}, booted.instance, seed({ id: page.id }));
    return { ...booted, page };
  }

  it("lists one refusal per referring document when the named delete pipeline runs the guard", async () => {
    const { instance, page } = await referenced();
    attach(instance, writeManifest({ deleteMedia: [["references.guard:media"]] }));
    const refusals = [
      { reason: "reference", step: "references.guard:media", type: "pages", id: page.id, consent: "breakReferences" },
    ];
    const single = await run(["references.referrers:media?deletedBy=deleteMedia"], { params: { id: "m1" } }, instance);
    expect(single.result).toMatchObject({ refusals });
    const many = await run(
      ["references.referrersMany:media?deletedBy=deleteMedia"],
      { query: { ids: "m1,unused" } },
      instance,
    );
    expect(many.result).toMatchObject({ refusals: { m1: refusals, unused: [] } });
  });

  it("refuses nothing when the named delete pipeline runs no guard for the target", async () => {
    const { instance } = await referenced();
    attach(instance, writeManifest({ deleteMedia: [["references.guard:pages"]] }));
    const single = await run(["references.referrers:media?deletedBy=deleteMedia"], { params: { id: "m1" } }, instance);
    expect(single.result).toMatchObject({ referrers: [{ type: "pages" }], refusals: [] });
  });

  it("stops the boot when deletedBy names a pipeline that does not exist", async () => {
    const { instance } = await boot();
    const manifest = writeManifest({ asks: [["references.referrersMany:media?deletedBy=gone"]] });
    expect(() => attach(instance, manifest)).toThrow(
      'references/default: pipeline "asks": references.referrersMany:media?deletedBy=gone names the delete pipeline "gone", which does not exist',
    );
  });
});
