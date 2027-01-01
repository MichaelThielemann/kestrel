import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import {
  CONTENT,
  type Content,
  type ContentDocument,
  type ContentModel,
} from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { RENDERER, type Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { SITE, type Site } from "@michaelthielemann/kestrel-contracts/site";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps, StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok as okStep } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { Delivery } from "./impl.ts";
import type { Introspection, Manifest } from "@michaelthielemann/kestrel";
import module, { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", localized: true, required: true },
        title: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
  },
};

function fakeContent() {
  const rows = new Map<string, Record<string, unknown>>();
  const resolve = (row: Record<string, unknown>, locale: string, fallback: boolean): ContentDocument => {
    const pick = (f: string) => row[`${f}__${locale}`] ?? (fallback ? row[`${f}__de`] : undefined) ?? null;
    return {
      id: String(row.id),
      createdAt: 1,
      updatedAt: 1,
      slug: pick("slug"),
      title: pick("title"),
      status: pick("status"),
    };
  };
  const content: Content = {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(_t, id, o) {
      const r = id === undefined ? undefined : rows.get(id);
      return ok(r ? resolve(r, o?.locale ?? "de", o?.fallback ?? false) : null);
    },
    async list(_t, filter = {}, o = {}) {
      const all = [...rows.values()]
        .map((r) => resolve(r, o.locale ?? "de", false))
        .filter((d) => matchesFilter(d, filter));
      return ok({ items: all.slice(o.offset ?? 0, (o.offset ?? 0) + (o.limit ?? all.length)), total: all.length });
    },
    create: () => Promise.reject(new Error("n/a")),
    set: () => Promise.reject(new Error("n/a")),
    update: () => Promise.reject(new Error("n/a")),
    remove: () => Promise.reject(new Error("n/a")),
    removeTranslation: () => Promise.reject(new Error("n/a")),
  };
  const put = (id: string, values: Record<string, unknown>) => rows.set(id, { ...(rows.get(id) ?? { id }), ...values });
  return { content, put };
}

const site: Site = {
  resolve: () => Promise.reject(new Error("n/a")),
  pathOf(_t, doc, o = {}) {
    const slug = doc.slug;
    if (typeof slug !== "string" || slug === "") return null;
    const locale = o.locale ?? doc._locale;
    const rules = o.rules ?? {};
    const prefixed = locale !== undefined && (rules.prefixPrimary === true || locale !== model.defaultLocale);
    return `/${[...(prefixed ? [locale] : []), ...(slug === (rules.home ?? "home") ? [] : [slug])].join("/")}`;
  },
  resolveLinks: async (_t, doc) => ok({ ...doc, _links: { resolved: { path: "/x", locale: "de" } } }),
};

function fakeBlobs(): Blobstore & { blobs: Map<string, { data: Uint8Array; contentType: string }> } {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    blobs,
    async put(k, data, options) {
      blobs.set(k, { data, contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(k) {
      return ok(blobs.get(k)?.data ?? null);
    },
    async remove(k) {
      blobs.delete(k);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) throw new Error(`${from} not found`);
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(p) {
      return ok([...blobs].filter(([k]) => k.startsWith(p)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
}

function fakeRenderer(): Renderer {
  return {
    formats: () => ["html"],
    async render(input) {
      return ok({
        kind: "rendered",
        data: `<h1>${String(input.document.title)}</h1>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
}

function moduleDeps(providers: {
  content: Content;
  site: Site;
  renderer: Renderer;
  blobs: Blobstore;
  db: ReturnType<typeof createFakePersistence>;
}): Deps {
  const map = new Map<string, unknown>([
    [CONTENT.name, providers.content],
    [SITE.name, providers.site],
    [RENDERER.name, providers.renderer],
    [BLOBSTORE.name, providers.blobs],
    [PERSISTENCE.name, providers.db],
  ]);
  return {
    get<T>(contract: Contract<T>): T {
      if (!map.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(map.get(contract.name), "host");
    },
    find: <T>(): T | undefined => undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

const pagesType = { slugField: "slug", statusField: "status", publishedValue: "published", home: "home" };

async function boot(
  renderer: Renderer = fakeRenderer(),
): Promise<{ instance: Delivery; put: ReturnType<typeof fakeContent>["put"]; blobs: ReturnType<typeof fakeBlobs> }> {
  const { content, put } = fakeContent();
  const config = configSchema.parse({ types: { pages: pagesType }, prefix: "site/" });
  const blobs = fakeBlobs();
  const instance = boundaryCast<Delivery>(
    await module.setup(config, moduleDeps({ content, site, renderer, blobs, db: createFakePersistence() })),
    "host",
  );
  return { instance, put, blobs };
}

const seedId: Step = async (ctx) => okStep({ ...ctx, result: { id: ctx.params.id } });

describe("delivery/static module via runPipeline", () => {
  it("publish renders and stores the published locales of the document named by result.id, merging `_delivery` into the result", async () => {
    const { instance, put } = await boot();
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const pipeline = definePipeline({ name: "publish", steps: ["seed.id", "delivery.publish:pages"] });
    const result = await runPipeline(
      pipeline,
      { params: { id: "p1" } },
      { modules: [{ module, instance }], steps: { "seed.id": seedId } },
    );
    expect(result.status).toBe(200);
    const body = boundaryCast<{ id: string; _delivery: Array<{ locale: string; state: string }> }>(
      result.result,
      "host",
    );
    expect(body.id).toBe("p1");
    expect(body._delivery).toContainEqual(expect.objectContaining({ locale: "de", state: "live" }));
  });

  it("publish falls back to the event payload's id when the result has none", async () => {
    const { instance, put } = await boot();
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const pipeline = definePipeline({ name: "publish", steps: ["delivery.publish:pages"] });
    const result = await runPipeline(pipeline, { payload: { id: "p1" } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(
      boundaryCast<{ _delivery: Array<{ locale: string; state: string }> }>(result.result, "host")._delivery,
    ).toContainEqual(expect.objectContaining({ locale: "de", state: "live" }));
  });

  it("publish answers 400 VALIDATION when neither the result nor the payload names a document", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "publish", steps: ["delivery.publish:pages"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });

  it("readStatus reports publish status per locale", async () => {
    const { instance, put } = await boot();
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const publish = definePipeline({ name: "publish", steps: ["seed.id", "delivery.publish:pages"] });
    await runPipeline(
      publish,
      { params: { id: "p1" } },
      { modules: [{ module, instance }], steps: { "seed.id": seedId } },
    );
    const pipeline = definePipeline({ name: "readStatus", steps: ["delivery.readStatus:pages"] });
    const result = await runPipeline(pipeline, { params: { id: "p1" } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(Array.isArray(result.result)).toBe(true);
  });

  it("unpublish removes the rendered output", async () => {
    const { instance, put, blobs } = await boot();
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const publish = definePipeline({ name: "publish", steps: ["seed.id", "delivery.publish:pages"] });
    await runPipeline(
      publish,
      { params: { id: "p1" } },
      { modules: [{ module, instance }], steps: { "seed.id": seedId } },
    );
    const publishedKeys = [...blobs.blobs.keys()];
    expect(publishedKeys.length).toBeGreaterThan(0);
    const pipeline = definePipeline({ name: "unpublish", steps: ["delivery.unpublish:pages"] });
    const result = await runPipeline(pipeline, { params: { id: "p1" } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    for (const key of publishedKeys) expect(blobs.blobs.has(key)).toBe(false);
  });

  it("unpublish falls back to the event payload's id when params carries none", async () => {
    const { instance, put, blobs } = await boot();
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const publish = definePipeline({ name: "publish", steps: ["seed.id", "delivery.publish:pages"] });
    await runPipeline(
      publish,
      { params: { id: "p1" } },
      { modules: [{ module, instance }], steps: { "seed.id": seedId } },
    );
    const publishedKeys = [...blobs.blobs.keys()];
    const pipeline = definePipeline({ name: "unpublish", steps: ["delivery.unpublish:pages"] });
    const result = await runPipeline(pipeline, { payload: { id: "p1" } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    for (const key of publishedKeys) expect(blobs.blobs.has(key)).toBe(false);
  });

  it("unpublish answers 400 VALIDATION when neither params nor the payload names a document", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "unpublish", steps: ["delivery.unpublish:pages"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });

  it("publishAll re-renders every document of the type", async () => {
    const { instance, put } = await boot();
    put("p1", { slug__de: "p1", title__de: "1", status__de: "published" });
    const pipeline = definePipeline({ name: "publishAll", steps: ["delivery.publishAll:pages"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toMatchObject({ documents: 1, live: 1, errors: 0 });
  });

  it("exportIndexes and exportLlmsFull add their entry counts to the result", async () => {
    const { instance, put } = await boot();
    put("p1", { slug__de: "p1", title__de: "1", status__de: "published" });
    const publish = definePipeline({ name: "publish", steps: ["seed.id", "delivery.publish:pages"] });
    await runPipeline(
      publish,
      { params: { id: "p1" } },
      { modules: [{ module, instance }], steps: { "seed.id": seedId } },
    );
    const pipeline = definePipeline({ name: "exports", steps: ["delivery.exportIndexes", "delivery.exportLlmsFull"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(200);
    expect(result.result).toEqual({ _indexes: { entries: 1 }, _llmsFull: { entries: 0 } });
  });

  it("has no exportLlms or requestLlms step", async () => {
    const { instance } = await boot();
    const steps = Object.keys(module.steps!(instance));
    expect(steps).toEqual(expect.arrayContaining(["exportIndexes", "exportLlmsFull", "requestIndexes"]));
    expect(steps).not.toContain("exportLlms");
    expect(steps).not.toContain("requestLlms");
  });

  it("readStatus answers VALIDATION without params.id (no step in this package declares a payload schema)", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "readStatus-invalid", steps: ["delivery.readStatus:pages"] });
    const result = await runPipeline(pipeline, {}, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });
});

describe("delivery/static: atomicSafe is pinned", () => {
  it("matches the shipped table", async () => {
    const { instance } = await boot();
    const describeMap = boundaryCast<Record<string, StepDescription | ((arg: string) => StepDescription)>>(
      module.describe!(instance),
      "host",
    );
    const expected: Record<string, boolean> = {
      readStatus: true,
      publish: false,
      unpublish: false,
      publishAll: false,
      exportIndexes: false,
      exportLlmsFull: false,
      markDependents: false,
      markAll: false,
      checkBuild: false,
      republishOutput: false,
      requestIndexes: false,
      resumeStale: false,
      retryStale: false,
      readStaleStatus: true,
      readIndexFile: false,
    };
    for (const [name, expect_] of Object.entries(expected)) {
      const description = describeMap[name];
      const resolved = typeof description === "function" ? description("pages") : description;
      expect(resolved?.atomicSafe === true, `${name}.atomicSafe`).toBe(expect_);
    }
  });
});

function introspection(parts: {
  pipelines: Array<{ name: string; steps: string[] }>;
  events: Array<{ event: string; pipeline: string }>;
  hook: string;
}): Introspection {
  const manifest: Manifest = {
    core: { version: "0.0.0" },
    contracts: [],
    modules: [
      {
        name: parts.hook,
        use: parts.hook,
        version: null,
        provides: [],
        requires: [],
        optional: [],
        config: { schema: {}, variables: [] },
        steps: [],
        eventHook: true,
        atomicScope: false,
        emits: [],
      },
    ],
    steps: [],
    pipelines: parts.pipelines.map((p) => ({
      name: p.name,
      steps: p.steps.map((step) => ({
        spec: step,
        name: step,
        module: "delivery/static",
        description: { summary: "", reads: [], writes: [] },
      })),
    })),
    triggers: { http: [], events: parts.events, crons: [] },
    warnings: [],
  };
  return {
    describe: () => manifest,
    observe: () => () => {},
    health: () => ({ ok: true, restartRequired: false, modules: [] }),
  };
}

function checkEventsWiring(kestrel: Introspection, llmsFull = true, search = false): void {
  module.attach!(boundaryCast<Delivery>({ render: "events", llmsFull, search }, "host"), kestrel);
}

describe("delivery/static: dependencies config and the events wiring", () => {
  const wired = {
    pipelines: [
      { name: "republishOutput", steps: ["delivery.republishOutput"] },
      { name: "refreshIndexes", steps: ["delivery.exportIndexes"] },
      { name: "refreshLlms", steps: ["delivery.exportLlmsFull"] },
    ],
    events: [
      { event: "delivery.outputStale", pipeline: "republishOutput" },
      { event: "delivery.indexesStale", pipeline: "refreshIndexes" },
      { event: "delivery.llmsStale", pipeline: "refreshLlms" },
    ],
  };

  it("defaults to the background loop with the documented bounds", () => {
    expect(configSchema.parse({ types: {} }).dependencies).toEqual({
      render: "background",
      rendererReadsDocument: false,
      maxPerRender: 1000,
      renderTimeoutSeconds: 60,
      maxAttempts: 5,
      backoffSeconds: [60, 300, 900, 3600],
      claimTtlSeconds: 300,
      maxAgeSeconds: null,
      indexesDelayMs: 1000,
    });
  });

  it("refuses a render timeout that, over every format, is not below the claim lifetime, naming both keys", () => {
    const parsed = configSchema.safeParse({
      types: {},
      dependencies: { renderTimeoutSeconds: 300, claimTtlSeconds: 300 },
    });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain(
      "dependencies.renderTimeoutSeconds (300) times the 1 format(s) must be below dependencies.claimTtlSeconds (300)",
    );
    expect(
      configSchema.safeParse({
        types: {},
        formats: ["html", "pdf"],
        dependencies: { renderTimeoutSeconds: 100, claimTtlSeconds: 150 },
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        types: {},
        formats: ["html"],
        dependencies: { renderTimeoutSeconds: 100, claimTtlSeconds: 150 },
      }).success,
    ).toBe(true);
  });

  it("accepts the queue wiring", () => {
    expect(() => checkEventsWiring(introspection({ ...wired, hook: "events/queue" }))).not.toThrow();
  });

  it('refuses render "events" without a job trigger for delivery.outputStale', () => {
    expect(() =>
      checkEventsWiring(
        introspection({ ...wired, events: [wired.events[1]!, wired.events[2]!], hook: "events/queue" }),
      ),
    ).toThrow(
      'dependencies.render "events" needs a trigger that runs a pipeline with delivery.republishOutput on "delivery.outputStale"',
    );
  });

  it('refuses render "events" when the delivery.outputStale trigger runs a pipeline without delivery.republishOutput', () => {
    const events = [{ event: "delivery.outputStale", pipeline: "refreshLlms" }, wired.events[1]!, wired.events[2]!];
    expect(() => checkEventsWiring(introspection({ ...wired, events, hook: "events/queue" }))).toThrow(
      /delivery\.republishOutput/,
    );
  });

  it('refuses render "events" without an export trigger for delivery.indexesStale', () => {
    expect(() =>
      checkEventsWiring(
        introspection({ ...wired, events: [wired.events[0]!, wired.events[2]!], hook: "events/queue" }),
      ),
    ).toThrow(
      'dependencies.render "events" needs a trigger that runs a pipeline with delivery.exportIndexes on "delivery.indexesStale"',
    );
  });

  it('refuses render "events" with llms.full but without an export trigger for delivery.llmsStale', () => {
    expect(() =>
      checkEventsWiring(
        introspection({ ...wired, events: [wired.events[0]!, wired.events[1]!], hook: "events/queue" }),
      ),
    ).toThrow(
      'dependencies.render "events" needs a trigger that runs a pipeline with delivery.exportLlmsFull on "delivery.llmsStale"',
    );
  });

  it("needs no delivery.llmsStale trigger without llms.full", () => {
    expect(() =>
      checkEventsWiring(
        introspection({ ...wired, events: [wired.events[0]!, wired.events[1]!], hook: "events/queue" }),
        false,
      ),
    ).not.toThrow();
  });

  it("needs a trigger that runs delivery.exportSearchIndex on delivery.searchStale only with search.enabled", () => {
    const message =
      'dependencies.render "events" needs a trigger that runs a pipeline with delivery.exportSearchIndex on "delivery.searchStale"';
    expect(() => checkEventsWiring(introspection({ ...wired, hook: "events/queue" }), true, true)).toThrow(message);
    const complete = {
      pipelines: [...wired.pipelines, { name: "refreshSearch", steps: ["delivery.exportSearchIndex"] }],
      events: [...wired.events, { event: "delivery.searchStale", pipeline: "refreshSearch" }],
    };
    expect(() => checkEventsWiring(introspection({ ...complete, hook: "events/queue" }), true, true)).not.toThrow();
  });

  it("needs a trigger that runs delivery.exportData on delivery.dataStale only with data.collections", () => {
    const attach = (parts: Parameters<typeof introspection>[0]) => () =>
      module.attach!(
        boundaryCast<Delivery>({ render: "events", llmsFull: true, search: false, dataCollections: ["team"] }, "host"),
        introspection(parts),
      );
    const pipelines = [...wired.pipelines, { name: "teamDependents", steps: ["delivery.markDependents:team"] }];
    const events = [...wired.events, { event: "team.updated", pipeline: "teamDependents" }];
    expect(attach({ pipelines, events, hook: "events/queue" })).toThrow(
      'dependencies.render "events" needs a trigger that runs a pipeline with delivery.exportData on "delivery.dataStale"',
    );
    expect(
      attach({
        pipelines: [...pipelines, { name: "refreshData", steps: ["delivery.exportData"] }],
        events: [...events, { event: "delivery.dataStale", pipeline: "refreshData" }],
        hook: "events/queue",
      }),
    ).not.toThrow();
  });

  it("refuses a pipeline that stores what a step after delivery.deliveredPaths answers when nothing runs on delivery.pathsChanged", () => {
    let announced = 0;
    const attach = (effect: "read" | "write", events: Array<{ event: string; pipeline: string }>) => () => {
      const base = introspection({
        pipelines: [
          { name: "refreshList", steps: ["delivery.deliveredPaths", "list.export"] },
          { name: "showList", steps: ["list.show"] },
        ],
        events,
        hook: "events/direct",
      });
      const manifest = base.describe();
      const pipelines = manifest.pipelines.map(({ name, steps }) => ({
        name,
        steps: steps.map((step) =>
          step.name === "list.export"
            ? { ...step, description: { ...step.description, effect, reads: ["deliveredPaths?"] } }
            : step,
        ),
      }));
      announced = 0;
      module.attach!(
        boundaryCast<Delivery>(
          {
            render: "background",
            exportChangedOptions: () => {},
            announcePathsAfterStart: () => void (announced += 1),
          },
          "host",
        ),
        { ...base, describe: () => ({ ...manifest, pipelines }) },
      );
    };
    expect(attach("write", [])).toThrow(
      'delivery/static: delivery.deliveredPaths runs in refreshList, but no trigger runs it on "delivery.pathsChanged"',
    );
    expect(attach("write", [{ event: "delivery.pathsChanged", pipeline: "showList" }])).toThrow(
      'delivery/static: the trigger on "delivery.pathsChanged" runs showList, which stores no list after delivery.deliveredPaths',
    );
    expect(attach("write", [{ event: "delivery.pathsChanged", pipeline: "showList" }])).toThrow(
      "put delivery.deliveredPaths in front of the step in showList that writes the list, or trigger refreshList",
    );
    expect(attach("write", [{ event: "delivery.pathsChanged", pipeline: "refreshList" }])).not.toThrow();
    expect(announced).toBe(1);
    expect(attach("read", [])).not.toThrow();
    expect(announced).toBe(0);
  });

  it("refuses a collection in data.collections whose changes run no delivery.markDependents, also in background mode", () => {
    const attach = (steps: string[], events: Array<{ event: string; pipeline: string }>) => () =>
      module.attach!(
        boundaryCast<Delivery>(
          { render: "background", dataCollections: ["team", "departments"], exportChangedOptions: () => {} },
          "host",
        ),
        introspection({ pipelines: [{ name: "changed", steps }], events, hook: "events/direct" }),
      );
    const triggered = [{ event: "team.updated", pipeline: "changed" }];
    expect(attach(["delivery.markDependents:team"], triggered)).toThrow(
      "data.collections lists departments, but no trigger runs a pipeline with delivery.markDependents:departments",
    );
    expect(attach(["delivery.markDependents:team", "delivery.markDependents:departments"], [])).toThrow(
      "data.collections lists team, departments, but no trigger runs a pipeline",
    );
    expect(attach(["delivery.markDependents:team", "delivery.markDependents:departments"], triggered)).not.toThrow();
  });

  describe("a collection in data.collections", () => {
    type Pipelines = Record<string, { steps: string[]; on?: string; http?: boolean; cron?: boolean }>;
    const attach =
      (pipelines: Pipelines, collections = ["team"], more: { dataMedia?: string[]; warned?: string[] } = {}) =>
      () => {
        const base = introspection({ pipelines: [], events: [], hook: "events/direct" }).describe();
        const storing = {
          summary: "",
          reads: [],
          writes: ["result"],
          errors: { 409: "stale" },
          effect: "write",
        } satisfies StepDescription;
        const deleting = { summary: "", reads: [], writes: ["result"], effect: "write" } satisfies StepDescription;
        const reading = { summary: "", reads: [], writes: ["result"], effect: "read" } satisfies StepDescription;
        const described: Record<string, [string, StepDescription]> = {
          "content.create": ["content/default", storing],
          "content.update": ["content/default", storing],
          "content.set": ["content/default", storing],
          "content.markTranslationCurrent": ["content/default", { ...storing, storesDocument: false }],
          "content.remove": ["content/default", deleting],
          "content.removeTranslation": ["content/default", storing],
          "content.list": ["content/default", reading],
          "workflow.apply": ["workflow/default", storing],
          "workflow.applyScheduled": ["workflow/default", deleting],
          "workflow.schedule": ["workflow/default", storing],
        };
        const named = Object.entries(pipelines);
        const manifest: Manifest = {
          ...base,
          modules: [
            ...base.modules,
            { ...base.modules[0]!, name: "content/default", use: "content", provides: ["content@1"], eventHook: false },
          ],
          pipelines: named.map(([name, { steps }]) => ({
            name,
            steps: steps.map((spec) => {
              const step = spec.split(":")[0]!;
              const [owner, description] = described[step] ?? ["other", reading];
              return { spec, name: step, module: owner, description };
            }),
          })),
          triggers: {
            http: named.flatMap(([pipeline, { http }]) =>
              http === true ? [{ method: "POST", path: `/${pipeline}`, pipeline }] : [],
            ),
            events: named.flatMap(([pipeline, { on }]) =>
              on === undefined ? [] : on.split(" ").map((event) => ({ event, pipeline })),
            ),
            crons: named.flatMap(([pipeline, { cron }]) =>
              cron === true ? [{ expression: "* * * * *", pipeline }] : [],
            ),
          },
        };
        const instance = {
          render: "background",
          dataCollections: collections,
          dataMedia: more.dataMedia,
          exportChangedOptions: () => {},
        };
        module.attach!(boundaryCast<Delivery>(instance, "host"), {
          ...introspection({ pipelines: [], events: [], hook: "events/direct" }),
          describe: () => manifest,
          warn: ({ check, message, hint }) => void more.warned?.push(`${check}: ${message} hint: ${hint}`),
        });
      };
    const marks = (on: string) => ({ steps: ["delivery.markDependents:team"], on });

    it("starts when every event its pipelines raise after a change marks the dependents", () => {
      expect(
        attach({
          createTeam: { steps: ["authn.requireUser", "content.create:team", "events.emit:team.created"], http: true },
          updateTeam: {
            steps: ["content.update:team?expectedUpdatedAt=required", "events.emit:team.updated", "events.relay"],
            http: true,
          },
          deleteTeam: {
            steps: ["content.remove:team", "events.emit:team.deleted", "events.emit:audit.noted"],
            http: true,
          },
          translated: { steps: ["content.markTranslationCurrent:team"], http: true },
          scheduleTeam: { steps: ["workflow.schedule:team?transition=publish"], http: true },
          listTeam: { steps: ["content.list:team"], http: true },
          updateOther: { steps: ["content.update:other", "events.emit:other.updated"], http: true },
          untriggered: { steps: ["content.update:team"] },
          inline: { steps: ["content.update:team", "delivery.markDependents:team"], cron: true },
          teamDependents: marks("team.created team.updated team.deleted"),
        }),
      ).not.toThrow();
    });

    it.each([
      ["content.remove:team", "team.deleted"],
      ["content.removeTranslation:team", "team.translationRemoved"],
      ["content.update:team", "team.withdrawn"],
      ["workflow.apply:team?transition=unpublish", "team.unpublished"],
      ["workflow.applyScheduled:team", "team.unpublished"],
    ])("refuses to start when only another event marks the dependents: %s raises %s", (step, event) => {
      const wired: Pipelines = {
        updateTeam: { steps: ["content.update:team", "events.emit:team.updated"], http: true },
        teamDependents: marks("team.updated"),
      };
      expect(attach(wired)).not.toThrow();
      expect(attach({ ...wired, other: { steps: [step, `events.emit:${event}`], http: true } })).toThrow(
        `data.collections lists team, but nothing runs delivery.markDependents:team after these changes: ${step} in the pipeline other, which raises ${event}`,
      );
      expect(attach({ ...wired, other: { steps: [step, `events.emit:${event}`], cron: true } })).toThrow(event);
    });

    describe("that names files of the media library", () => {
      const dataMedia = ['team: "photo"'];
      const wired: Pipelines = {
        teamDependents: marks("team.updated"),
        resume: { steps: ["delivery.resumeStale"], cron: true },
      };
      const media: Pipelines = { mediaDependents: { steps: ["delivery.markDependents:media"], on: "media.updated" } };

      it("refuses to start when no trigger runs the step that hears of a change in the library", () => {
        const message =
          'data.collections names files of the media library (team: "photo"), but no trigger runs a pipeline with delivery.markDependents:media, so a file that goes into the trash or gets another text would stay in the data files as it was; run the step on every event that changes a file or its sizes, such as media.updated, media.deleted, media.trashed, media.restored and images.variantsChanged';
        expect(attach(wired, ["team"], { dataMedia })).toThrow(message);
        expect(
          attach({ ...wired, mediaDependents: { steps: ["delivery.markDependents:media"] } }, ["team"], { dataMedia }),
        ).toThrow(message);
        expect(attach({ ...wired, ...media }, ["team"], { dataMedia })).not.toThrow();
        expect(attach(wired, ["team"], { dataMedia: [] })).not.toThrow();
      });

      it("warns when no trigger runs the recovery pass, the only thing that repairs a lost change of a file", () => {
        const warned: string[] = [];
        attach({ ...wired, ...media }, ["team"], { dataMedia, warned })();
        attach({ teamDependents: marks("team.updated") }, ["team"], { warned })();
        expect(warned).toEqual([]);
        attach(
          { ...media, teamDependents: marks("team.updated"), resume: { steps: ["delivery.resumeStale"] } },
          ["team"],
          { dataMedia, warned },
        )();
        expect(warned).toEqual([
          'data-media-recovery: data.collections names files of the media library (team: "photo"), but no trigger runs a pipeline with delivery.resumeStale, so a change whose event is lost stays out of the data files until the next export hint: run delivery.resumeStale on a cron, such as */5 * * * *',
        ]);
      });
    });

    it("refuses to start when a pipeline changes an entry and raises no event after it", () => {
      const wired: Pipelines = {
        teamDependents: marks("team.updated"),
        other: { steps: ["events.emit:team.updated", "content.update:team"], http: true },
      };
      expect(attach(wired)).toThrow("content.update:team in the pipeline other, which raises no event");
    });
  });

  it("refuses an exportLlms subscriber in place of exportLlmsFull", () => {
    const pipelines = [
      wired.pipelines[0]!,
      wired.pipelines[1]!,
      { name: "refreshLlms", steps: ["delivery.exportLlms"] },
    ];
    expect(() => checkEventsWiring(introspection({ ...wired, pipelines, hook: "events/queue" }))).toThrow(
      /delivery\.exportLlmsFull/,
    );
  });

  it('refuses render "events" under events/direct, which would render inside the marking request', () => {
    expect(() => checkEventsWiring(introspection({ ...wired, hook: "events/direct" }))).toThrow(/events\/direct/);
  });

  it("attaches without a wiring check in background mode", () => {
    let started = 0;
    const instance = { render: "background", exportChangedOptions: () => void (started += 1) };
    expect(() =>
      module.attach!(
        boundaryCast<Delivery>(instance, "host"),
        introspection({ pipelines: [], events: [], hook: "events/direct" }),
      ),
    ).not.toThrow();
    expect(started).toBe(1);
  });

  it('warns at boot when render "events" has no pipeline that asks for an index export', () => {
    const hints: Array<string | undefined> = [];
    const warned = (steps: string[]): string[] => {
      const checks: string[] = [];
      const kestrel = introspection({
        ...wired,
        pipelines: [...wired.pipelines, { name: "extra", steps }],
        hook: "events/queue",
      });
      module.attach!(boundaryCast<Delivery>({ render: "events", llmsFull: true, search: false }, "host"), {
        ...kestrel,
        warn: ({ check, message, hint }) => {
          checks.push(check);
          hints.push(hint);
          expect(message).toMatch(/nor a changed data option the data files$/);
        },
      });
      return checks;
    };
    expect(warned(["delivery.publish:pages"])).toEqual(["index-exports"]);
    expect(hints).toEqual([
      "run delivery.requestIndexes after every publish and unpublish and in the pipeline that runs delivery.checkBuild at boot, and delivery.resumeStale on a cron",
    ]);
    expect(warned(["delivery.publish:pages", "delivery.requestIndexes"])).toEqual([]);
    expect(warned(["delivery.resumeStale"])).toEqual([]);
    expect(warned(["delivery.publish:pages", "delivery.exportIndexes"])).toEqual([]);
  });

  it("exports only the module, its config schema, its reasons, its blob areas and the tables of its instance state", async () => {
    const exported = await import("./module.ts");
    expect(Object.keys(exported).sort()).toEqual([
      "DELIVERY_INSTANCE_STATE",
      "DELIVERY_REASONS",
      "PUBLISH_ALL_REASONS",
      "PUBLISH_REASONS",
      "blobAreas",
      "configSchema",
      "default",
    ]);
  });

  it('refuses render "events" without an events@1 provider at setup', async () => {
    const { content } = fakeContent();
    const config = configSchema.parse({ types: { pages: pagesType }, dependencies: { render: "events" } });
    await expect(
      module.setup(
        config,
        moduleDeps({ content, site, renderer: fakeRenderer(), blobs: fakeBlobs(), db: createFakePersistence() }),
      ),
    ).rejects.toThrow('dependencies.render "events" needs an events@1 provider');
  });
});

describe("delivery/static dependency steps via runPipeline", () => {
  it("markDependents reads the changed ids from payload id and ids and adds _dependents", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "dependents", steps: ["delivery.markDependents:speakers"] });
    const result = await runPipeline(
      pipeline,
      { payload: { id: null, ids: ["a", "b"] } },
      { modules: [{ module, instance }] },
    );
    expect(result.status).toBe(200);
    expect(result.result).toEqual({ _dependents: { marked: 0 } });
  });

  it("exportData writes one collection or all, and readData answers a file with its hash as ETag, 404 for one that is not there", async () => {
    const { content, put } = fakeContent();
    const blobs = fakeBlobs();
    const config = configSchema.parse({
      types: { pages: pagesType },
      prefix: "site/",
      data: { collections: { pages: { liveWhen: {}, fields: ["title"] } } },
    });
    const instance = boundaryCast<Delivery>(
      await module.setup(
        config,
        moduleDeps({ content, site, renderer: fakeRenderer(), blobs, db: createFakePersistence() }),
      ),
      "host",
    );
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const run = (step: string, input: Parameters<typeof runPipeline>[1]) =>
      runPipeline(definePipeline({ name: "data", steps: [step] }), input, { modules: [{ module, instance }] });
    await run("delivery.publish:pages", { payload: { id: "p1" } });
    expect((await run("delivery.exportData", { payload: { type: "pages" } })).result).toEqual({
      _data: { entries: 1 },
    });
    expect((await run("delivery.exportData", {})).result).toEqual({ _data: { entries: 1 } });
    expect((await run("delivery.exportData", { payload: { type: "team" } })).result).toEqual({ _data: { entries: 0 } });
    expect(await run("delivery.exportData", { payload: { type: 1 } })).toMatchObject({
      status: 400,
      code: "VALIDATION",
    });
    const file = blobs.blobs.get("site/_data/pages/de.json");
    expect(file?.contentType).toBe("application/json; charset=utf-8");
    const answer = await run("delivery.readData", { params: { collection: "pages", file: "de.json" } });
    expect(answer.result).toMatchObject({
      contentType: "application/json; charset=utf-8",
      filename: "de.json",
      headers: { etag: `"${createHash("sha256").update(file!.data).digest("hex")}"`, "cache-control": "no-cache" },
    });
    expect(boundaryCast<{ data: Uint8Array }>(answer.result, "host").data).toEqual(file!.data);
    expect(new TextDecoder().decode(file!.data)).toContain('{"id":"p1","_path":"/kontakt","title":"Kontakt"}');
    for (const params of [{ collection: "pages", file: "fr.json" }, { collection: "team", file: "de.json" }, {}])
      expect(await run("delivery.readData", { params })).toMatchObject({ status: 404, code: "NOT_FOUND" });
    await instance.close();
  });

  it("checkBuild answers VALIDATION without a build", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "checkBuild", steps: ["delivery.checkBuild"] });
    const result = await runPipeline(pipeline, { payload: {} }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
    expect(result.code).toBe("VALIDATION");
  });

  it("checkBuild, markAll, readStaleStatus and a publish answer their declared shapes", async () => {
    const { instance, put } = await boot();
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const publish = await runPipeline(
      definePipeline({ name: "publish", steps: ["delivery.publish:pages"] }),
      { payload: { id: "p1" } },
      { modules: [{ module, instance }] },
    );
    expect(boundaryCast<{ _delivery: unknown[] }>(publish.result, "host")._delivery[0]).toMatchObject({
      locale: "de",
      state: "live",
      stale: false,
      staleSince: null,
      staleFailed: false,
      staleError: null,
      dependencies: 0,
    });
    const checked = await runPipeline(
      definePipeline({ name: "checkBuild", steps: ["delivery.checkBuild"] }),
      { payload: { build: "b1" } },
      { modules: [{ module, instance }] },
    );
    expect(checked.result).toEqual({ changed: true, restored: false, marked: 2 });
    const all = await runPipeline(
      definePipeline({ name: "publishAll", steps: ["delivery.markAll:pages"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(all.result).toEqual({ marked: 2 });
    const status = await runPipeline(
      definePipeline({ name: "staleStatus", steps: ["delivery.readStaleStatus"] }),
      {},
      { modules: [{ module, instance }] },
    );
    expect(status.status).toBe(200);
    expect(status.result).toMatchObject({ failed: 0, abandoned: 0 });
    await instance.close();
  });

  it("checkBuild takes a restore from result._databaseRestoredAt that an earlier step wrote, and none without it", async () => {
    const { instance, put } = await boot();
    put("p1", { slug__de: "kontakt", title__de: "Kontakt", status__de: "published" });
    const build = definePipeline({ name: "checkBuild", steps: ["delivery.checkBuild"] });
    expect(
      (await runPipeline(build, { payload: { build: "b1" } }, { modules: [{ module, instance }] })).result,
    ).toMatchObject({ changed: true, restored: false });
    const restoredBoot = definePipeline({ name: "restoredBoot", steps: ["test.checkRestored", "delivery.checkBuild"] });
    const signal =
      (restoredAt: number | null): Step =>
      async (ctx) =>
        okStep({ ...ctx, result: { _databaseRestoredAt: restoredAt } });
    const quiet = await runPipeline(
      restoredBoot,
      { payload: { build: "b1" } },
      {
        modules: [{ module, instance }],
        steps: { "test.checkRestored": signal(null) },
        writes: { "test.checkRestored": ["result._databaseRestoredAt"] },
      },
    );
    expect(quiet.result).toEqual({ changed: false, restored: false, marked: 0 });
    const restored = await runPipeline(
      restoredBoot,
      { payload: { build: "b1" } },
      {
        modules: [{ module, instance }],
        steps: { "test.checkRestored": signal(1_000) },
        writes: { "test.checkRestored": ["result._databaseRestoredAt"] },
      },
    );
    expect(restored.result).toMatchObject({ changed: false, restored: true });
    expect(boundaryCast<{ marked: number }>(restored.result, "host").marked).toBeGreaterThan(0);
    await instance.close();
  });

  it("republishOutput answers VALIDATION without type, docId and locale", async () => {
    const { instance } = await boot();
    const pipeline = definePipeline({ name: "republishOutput", steps: ["delivery.republishOutput"] });
    const result = await runPipeline(pipeline, { payload: { type: "pages" } }, { modules: [{ module, instance }] });
    expect(result.status).toBe(400);
  });
});
