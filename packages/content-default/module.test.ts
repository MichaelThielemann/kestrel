import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, checkBoot, defineModule, KestrelBootError } from "@michaelthielemann/kestrel";
import type { ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE, type Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context, type Step, type StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import validateModule, { configSchema as validateConfigSchema } from "@michaelthielemann/kestrel-validate-jsonschema";
import module, { configSchema } from "./module.ts";
import { singleId } from "./impl.ts";
import { isContentWrite } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";

const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    notes: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], required: true },
      },
    },
    settings: { kind: "single", fields: { title: { type: "text" } } },
  },
};

async function boot(extra: Record<string, unknown> = {}, logger: Logger = silentLogger) {
  const db = createFakePersistence();
  const providers = new Map<string, unknown>([[PERSISTENCE.name, db]]);
  const deps: Deps = {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const config = configSchema.parse({ ...MODEL, ...extra });
  const instance = await module.setup(config, deps);
  return { instance, db };
}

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

describe("content/default module steps", () => {
  it("validate accepts a matching payload and leaves it unchanged for the next step", async () => {
    const { instance } = await boot();
    const payload = { slug: "a", title: "A", status: "draft" };
    const echo = { "test.echo": async (ctx: Context) => ok({ ...ctx, result: ctx.payload }) };
    const res = await run(["content.validate:notes", "test.echo"], { body: payload }, instance, echo);
    expect(res.status).toBe(200);
    expect(res.result).toEqual(payload);
  });

  it("validate and set accept a locale in the query, which the runner would refuse if the step did not declare it", async () => {
    const { instance } = await boot();
    const validated = await run(
      ["content.validate:notes"],
      { body: { slug: "a", title: "A", status: "draft" }, query: { locale: "en" } },
      instance,
    );
    expect(validated.status).toBe(200);
    const set = await run(["content.set:settings"], { body: { title: "My Site" }, query: { locale: "en" } }, instance);
    expect(set.status).toBe(200);
  });

  it("create stores a document", async () => {
    const { instance } = await boot();
    const res = await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host").slug).toBe("a");
  });

  it("answers 400 to a slug as long as a body allows", async () => {
    const { instance } = await boot();
    const res = await run(
      ["content.create:notes"],
      { body: { slug: "a".repeat(10 * 1024 * 1024), title: "A", status: "draft" } },
      instance,
    );
    expect(res.status).toBe(400);
    expect(res.error).toContain("$.slug longer than maxLength 255");
  });

  it("get reads a document by id", async () => {
    const { instance } = await boot();
    const created = await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance);
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    const res = await run(["content.get:notes"], { params: { id }, query: { locale: "de" } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host").slug).toBe("a");
  });

  it("list pages through the documents of a type", async () => {
    const { instance } = await boot();
    await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance);
    const res = await run(["content.list:notes"], { query: { limit: "10", offset: "0", sort: "slug" } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<{ total: number }>(res.result, "host").total).toBe(1);
  });

  it("update changes a document", async () => {
    const { instance } = await boot();
    const created = await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance);
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    const res = await run(["content.update:notes"], { params: { id }, body: { status: "published" } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host").status).toBe("published");
  });

  it("removeTranslation drops one locale of a document", async () => {
    const { instance } = await boot();
    const created = await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance);
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    await run(["content.update:notes"], { params: { id }, body: { title: "A-en" }, query: { locale: "en" } }, instance);
    const res = await run(["content.removeTranslation:notes"], { params: { id }, query: { locale: "en" } }, instance);
    expect(res.status).toBe(200);
  });

  it("describeModel answers the parsed model without maxLimit", async () => {
    const { instance } = await boot();
    const res = await run(["content.describeModel"], {}, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual(MODEL);
  });

  it("remove deletes a document", async () => {
    const { instance } = await boot();
    const created = await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance);
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    const res = await run(["content.remove:notes"], { params: { id } }, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ ok: true });
  });

  it("get answers a never-stored single as an empty document that matches its declared output", async () => {
    const { instance } = await boot();
    const res = await run(["content.get:settings"], {}, instance);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ title: null, _translations: { de: false, en: false } });
  });

  it("get answers a stored single with id and timestamps", async () => {
    const { instance } = await boot();
    await run(["content.set:settings"], { body: { title: "My Site" } }, instance);
    const res = await run(["content.get:settings"], {}, instance);
    expect(res.status).toBe(200);
    const doc = boundaryCast<ContentDocument>(res.result, "host");
    expect(doc.title).toBe("My Site");
    expect([typeof doc.id, typeof doc.createdAt, typeof doc.updatedAt]).toEqual(["string", "number", "number"]);
  });

  it("set replaces the settings singleton", async () => {
    const { instance } = await boot();
    const res = await run(["content.set:settings"], { body: { title: "My Site" } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host").title).toBe("My Site");
  });

  it("set without origin=import empties what the payload leaves out, and with it keeps that", async () => {
    const model = {
      types: {
        ...MODEL.types,
        settings: { kind: "single", fields: { title: { type: "text" }, claim: { type: "text" } } },
      },
    };
    const { instance } = await boot(model);
    await run(["content.set:settings"], { body: { title: "My Site", claim: "C" } }, instance);
    const kept = await run(["content.set:settings?origin=import"], { body: { title: "Imported" } }, instance);
    expect(kept.result).toMatchObject({ title: "Imported", claim: "C" });
    const replaced = await run(["content.set:settings"], { body: { title: "Saved" } }, instance);
    expect(replaced.result).toMatchObject({ title: "Saved", claim: null });
  });

  it("accepts null for optional fields and texts on create and set, and for every field on update, but not for another required field on create", async () => {
    const { instance } = await boot();
    const settings = await run(["content.set:settings"], { body: { title: null } }, instance);
    expect(settings.status).toBe(200);
    expect(boundaryCast<ContentDocument>(settings.result, "host").title).toBeNull();
    const created = await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance);
    expect(created.status).toBe(200);
    const cleared = await run(
      ["content.update:notes"],
      { params: { id: boundaryCast<ContentDocument>(created.result, "host").id }, body: { title: null } },
      instance,
    );
    expect(cleared.status).toBe(200);
    const untitled = await run(
      ["content.create:notes"],
      { body: { slug: "b", title: null, status: "draft" } },
      instance,
    );
    expect(boundaryCast<ContentDocument>(untitled.result, "host").title).toBeNull();
    const missing = await run(
      ["content.create:notes"],
      { body: { slug: null, title: "B", status: "draft" } },
      instance,
    );
    expect(missing).toMatchObject({ status: 400, code: "VALIDATION", step: "content.create:notes" });
    expect(missing.details?.problems).toEqual([{ path: "$.slug", message: "expected string, got null" }]);
    const without = await run(["content.create:notes"], { body: { slug: "c", status: "draft" } }, instance);
    expect(without).toMatchObject({ status: 400, code: "VALIDATION", step: "content.create:notes" });
  });

  describe("a list without limit", () => {
    async function seeded(count: number, extra: Record<string, unknown>) {
      const { instance } = await boot(extra);
      for (let i = 0; i < count; i++)
        await run(["content.create:notes"], { body: { slug: `n${i}`, title: `N${i}`, status: "draft" } }, instance);
      return instance;
    }

    it("answers at most maxLimit items with the full total", async () => {
      const instance = await seeded(7, { maxLimit: 5 });
      const res = await run(["content.list:notes"], {}, instance);
      expect(res.status).toBe(200);
      const page = boundaryCast<{ items: unknown[]; total: number }>(res.result, "host");
      expect(page.items).toHaveLength(5);
      expect(page.total).toBe(7);
    });

    it("answers at most defaultLimit items when it is set below maxLimit", async () => {
      const instance = await seeded(4, { maxLimit: 5, defaultLimit: 2 });
      const page = boundaryCast<{ items: unknown[]; total: number }>(
        (await run(["content.list:notes"], { query: { offset: "1" } }, instance)).result,
        "host",
      );
      expect(page.items).toHaveLength(2);
      expect(page.total).toBe(4);
    });

    it("still refuses a limit above maxLimit", async () => {
      const instance = await seeded(1, { maxLimit: 5 });
      const res = await run(["content.list:notes"], { query: { limit: "6" } }, instance);
      expect(res.status).toBe(400);
    });

    it("refuses a defaultLimit above maxLimit at setup", async () => {
      await expect(boot({ maxLimit: 5, defaultLimit: 6 })).rejects.toThrow(/defaultLimit/);
    });

    it("leaves content@1's own list unbounded for callers inside the process", async () => {
      const instance = await seeded(7, { maxLimit: 5 });
      const all = boundaryCast<{
        list: (type: string, filter: object) => Promise<{ ok: boolean; value: { items: unknown[] } }>;
      }>(instance, "host");
      const listed = await all.list("notes", {});
      expect(listed.value.items).toHaveLength(7);
    });
  });

  it("rejects a non-integer limit with 400 VALIDATION from the query schema", async () => {
    const { instance } = await boot();
    const res = await run(["content.list:notes"], { query: { limit: "abc" } }, instance);
    expect(res.status).toBe(400);
    expect(res.code).toBe("VALIDATION");
    expect(res.details?.problems).toEqual([{ path: "$.limit", message: "expected integer, got string" }]);
  });
});

const PUBLISH_MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], required: true, localized: true },
      },
    },
  },
};

async function bootPublish() {
  const db = createFakePersistence();
  const providers = new Map<string, unknown>([[PERSISTENCE.name, db]]);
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
  const instance = await module.setup(configSchema.parse(PUBLISH_MODEL), deps);
  return { instance };
}

describe("content/default: a fixed filter on get/list narrows _translations to it too", () => {
  it("get narrows _translations to the locales that pass the fixed filter", async () => {
    const { instance } = await bootPublish();
    const created = await run(
      ["content.create:pages"],
      { body: { slug: "oeffentlich", title: "Oeffentlich", status: "published" } },
      instance,
    );
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    await run(
      ["content.update:pages"],
      { params: { id }, query: { locale: "en" }, body: { slug: "secret-en", title: "Secret EN", status: "draft" } },
      instance,
    );

    const res = await run(["content.get:pages?status=published"], { params: { id } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host")._translations).toEqual({ de: true, en: false });
  });

  it("list narrows _translations per item, in one query per other locale", async () => {
    const { instance } = await bootPublish();
    const created = await run(
      ["content.create:pages"],
      { body: { slug: "oeffentlich", title: "Oeffentlich", status: "published" } },
      instance,
    );
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    await run(
      ["content.update:pages"],
      { params: { id }, query: { locale: "en" }, body: { slug: "secret-en", title: "Secret EN", status: "draft" } },
      instance,
    );
    await run(["content.create:pages"], { body: { slug: "zweite", title: "Zweite", status: "published" } }, instance);

    const res = await run(["content.list:pages?status=published"], {}, instance);
    expect(res.status).toBe(200);
    const items = boundaryCast<{ items: ContentDocument[]; total: number }>(res.result, "host");
    expect(items.total).toBe(2);
    expect(items.items.find((d) => d.id === id)?._translations).toEqual({ de: true, en: false });
  });

  it("leaves _translations untouched without a fixed filter", async () => {
    const { instance } = await bootPublish();
    const created = await run(
      ["content.create:pages"],
      { body: { slug: "oeffentlich", title: "Oeffentlich", status: "published" } },
      instance,
    );
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    await run(
      ["content.update:pages"],
      { params: { id }, query: { locale: "en" }, body: { slug: "secret-en", title: "Secret EN", status: "published" } },
      instance,
    );
    const res = await run(["content.get:pages"], { params: { id } }, instance);
    expect(boundaryCast<ContentDocument>(res.result, "host")._translations).toEqual({ de: true, en: true });
  });
});

describe("content/default: a fixed filter together with fallback=true is refused", () => {
  it("refuses to build content.get combining a fixed filter with fallback=true", async () => {
    const { instance } = await bootPublish();
    expect(() => run(["content.get:pages?status=published&fallback=true"], { params: { id: "x" } }, instance)).toThrow(
      /fallback/,
    );
  });

  it("refuses to build content.list combining a fixed filter with fallback=true", async () => {
    const { instance } = await bootPublish();
    expect(() => run(["content.list:pages?status=published&fallback=true"], {}, instance)).toThrow(/fallback/);
  });

  it("declares no step that amends a document or names its stored languages, and no write step takes an argument for it", async () => {
    const { instance } = await boot();
    const steps = module.steps!(instance);
    expect(Object.keys(steps).filter((name) => /amend|storedLocales/i.test(name))).toEqual([]);
    expect(Object.keys(module.describe!(instance)).filter((name) => /amend|storedLocales/i.test(name))).toEqual([]);
    for (const step of ["content.create:notes", "content.update:notes", "content.set:settings"]) {
      for (const argument of ["amend=true", "amends=true"])
        expect(() => run([`${step}?${argument}`], {}, instance), `${step}?${argument}`).toThrow(/amend/);
    }
  });

  it("refuses with a typed boot error of this module", async () => {
    const { instance } = await bootPublish();
    const steps = module.steps!(instance);
    let caught: unknown;
    try {
      steps.list("pages?status=published&fallback=true");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(KestrelBootError);
    expect(caught).toMatchObject({ code: "step-argument", module: "content/default" });
  });

  it("checkBoot reports it as a problem naming the pipeline, the step and the module instead of rejecting", async () => {
    const persistence = defineModule({
      name: "persistence/fake",
      provides: [PERSISTENCE],
      requires: [],
      configSchema: z.object({}).strict(),
      async setup() {
        return createFakePersistence();
      },
    });
    const step = "content.list:pages?status=published&fallback=true";
    const input = {
      config: {
        modules: [
          { use: "./persistence-fake.ts" },
          { use: "@michaelthielemann/kestrel-content-default", config: PUBLISH_MODEL },
        ],
        triggers: [],
      },
      modules: { "./persistence-fake.ts": persistence, "@michaelthielemann/kestrel-content-default": module },
      pipelines: [definePipeline({ name: "listPublished", steps: [step] })],
      logger: silentLogger,
    };
    const check = await checkBoot(input, { setup: "all" });
    expect(check.errors).toEqual([expect.objectContaining({ code: "step-argument", pipeline: "listPublished", step })]);
    expect(check.errors[0]?.reason).toContain('"content/default"');
    expect(check.errors[0]?.reason).toContain(step);
    await expect(bootKestrel(input)).rejects.toThrow(KestrelBootError);
  });

  it("still allows fallback=true alone and a fixed filter alone", async () => {
    const { instance } = await bootPublish();
    const created = await run(
      ["content.create:pages"],
      { body: { slug: "oeffentlich", title: "Oeffentlich", status: "published" } },
      instance,
    );
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    await expect(run(["content.get:pages?fallback=true"], { params: { id } }, instance)).resolves.toMatchObject({
      status: 200,
    });
    await expect(run(["content.get:pages?status=published"], { params: { id } }, instance)).resolves.toMatchObject({
      status: 200,
    });
  });
});

const CUSTOM_TYPE_MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true },
        title: { type: "text", required: true, localized: true },
        accent: { type: "text" },
        cta: { type: "json", localized: true },
      },
    },
  },
};

const CUSTOM_TYPE_SCHEMAS = {
  "pages.accent": { type: "string", pattern: "^#[0-9a-f]{6}$" },
  "pages.cta": {
    type: "object",
    properties: { href: { type: "string" }, label: { type: "string" } },
    required: ["href", "label"],
    additionalProperties: false,
  },
};

const CREATE_PAGE = ["validate.check:pages.accent", "validate.check:pages.cta", "content.create:pages"];
const UPDATE_PAGE = ["validate.check:pages.accent", "validate.check:pages.cta", "content.update:pages"];

async function bootWithValidator() {
  const db = createFakePersistence();
  const providers = new Map<string, unknown>([[PERSISTENCE.name, db]]);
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
  const content = await module.setup(configSchema.parse(CUSTOM_TYPE_MODEL), deps);
  const validator = await validateModule.setup(validateConfigSchema.parse({ schemas: CUSTOM_TYPE_SCHEMAS }), deps);
  return { content, validator };
}

function runWithValidator(
  steps: string[],
  input: Record<string, unknown>,
  content: unknown,
  validator: unknown,
): Promise<RunResult> {
  return runPipeline(definePipeline({ name: "test", steps }), input, {
    modules: [
      { module, instance: content },
      { module: validateModule, instance: validator },
    ],
  });
}

describe("content/default carries a custom field type as its storage type", () => {
  it("refuses a config that still names the custom type, naming the field", () => {
    const parsed = configSchema.safeParse({
      types: { pages: { kind: "multi", fields: { accent: { type: "color" } } } },
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path.join(".")).toBe("types.pages.fields.accent");
  });

  it("boots with the resolved model, stores the values and describes the storage type", async () => {
    const { content, validator } = await bootWithValidator();
    const created = await runWithValidator(
      CREATE_PAGE,
      { body: { slug: "a", title: "A", accent: "#2266cc", cta: { href: "/x", label: "X" } } },
      content,
      validator,
    );
    expect(created.status).toBe(200);
    const doc = boundaryCast<ContentDocument>(created.result, "host");
    expect(doc.accent).toBe("#2266cc");
    expect(doc.cta).toEqual({ href: "/x", label: "X" });

    const described = await runWithValidator(["content.describeModel"], {}, content, validator);
    expect(
      boundaryCast<{ types: { pages: { fields: Record<string, unknown> } } }>(described.result, "host").types.pages
        .fields,
    ).toMatchObject({ accent: { type: "text" }, cta: { type: "json", localized: true } });
  });

  it("answers an invalid value with 400 VALIDATION naming the field", async () => {
    const { content, validator } = await bootWithValidator();
    const res = await runWithValidator(
      CREATE_PAGE,
      { body: { slug: "a", title: "A", accent: "rebeccapurple" } },
      content,
      validator,
    );
    expect(res).toMatchObject({ status: 400, code: "VALIDATION", step: "validate.check:pages.accent" });
    expect(res.details?.fields).toEqual([{ field: "accent", message: 'must match pattern "^#[0-9a-f]{6}$"' }]);
    expect(res.details?.problems).toEqual([{ path: "/", message: 'must match pattern "^#[0-9a-f]{6}$"' }]);
    expect(res.error).toContain("pages.accent");
  });

  it("names a json-backed field whose object shape is wrong", async () => {
    const { content, validator } = await bootWithValidator();
    const res = await runWithValidator(
      CREATE_PAGE,
      { body: { slug: "a", title: "A", cta: { href: "/x" } } },
      content,
      validator,
    );
    expect(res).toMatchObject({ status: 400, code: "VALIDATION", step: "validate.check:pages.cta" });
    expect(res.details?.fields).toEqual([{ field: "cta", message: "must have required property 'label'" }]);
  });

  it("validates and stores a localized custom field per locale", async () => {
    const { content, validator } = await bootWithValidator();
    const created = await runWithValidator(
      CREATE_PAGE,
      { body: { slug: "a", title: "A", cta: { href: "/de", label: "DE" } } },
      content,
      validator,
    );
    const id = boundaryCast<ContentDocument>(created.result, "host").id;

    const broken = await runWithValidator(
      UPDATE_PAGE,
      { params: { id }, body: { title: "A-en", cta: { href: "/en" } }, query: { locale: "en" } },
      content,
      validator,
    );
    expect(broken).toMatchObject({ status: 400, code: "VALIDATION", step: "validate.check:pages.cta" });
    expect(broken.details?.fields).toEqual([{ field: "cta", message: "must have required property 'label'" }]);

    const updated = await runWithValidator(
      UPDATE_PAGE,
      { params: { id }, body: { title: "A-en", cta: { href: "/en", label: "EN" } }, query: { locale: "en" } },
      content,
      validator,
    );
    expect(updated.status).toBe(200);
    expect(boundaryCast<ContentDocument>(updated.result, "host").cta).toEqual({ href: "/en", label: "EN" });

    const german = await runWithValidator(
      ["content.get:pages"],
      { params: { id }, query: { locale: "de" } },
      content,
      validator,
    );
    expect(boundaryCast<ContentDocument>(german.result, "host").cta).toEqual({ href: "/de", label: "DE" });
  });

  it("leaves required-ness to the content model: an absent or null custom field passes the schema check", async () => {
    const { content, validator } = await bootWithValidator();
    const absent = await runWithValidator(CREATE_PAGE, { body: { slug: "a", title: "A" } }, content, validator);
    expect(absent.status).toBe(200);
    expect(boundaryCast<ContentDocument>(absent.result, "host").accent).toBeNull();

    const cleared = await runWithValidator(
      CREATE_PAGE,
      { body: { slug: "b", title: "B", accent: null } },
      content,
      validator,
    );
    expect(cleared.status).toBe(200);
    expect(boundaryCast<ContentDocument>(cleared.result, "host").accent).toBeNull();
  });
});

describe("content/default: rejectNullRequired", () => {
  const created = async (instance: unknown) =>
    boundaryCast<ContentDocument>(
      (await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance)).result,
      "host",
    );

  it("is on by default and can be switched off", () => {
    expect(configSchema.parse(MODEL).rejectNullRequired).toBe(true);
    expect(configSchema.parse({ ...MODEL, rejectNullRequired: false }).rejectNullRequired).toBe(false);
  });

  it("clears a required field with an explicit null when switched off", async () => {
    const { instance } = await boot({ rejectNullRequired: false });
    const doc = await created(instance);
    const res = await run(["content.update:notes"], { params: { id: doc.id }, body: { status: null } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host").status).toBeNull();
  });

  it("refuses an explicit null on a required field that is not localized, answers 400 with details.problems and leaves the document unchanged", async () => {
    const { instance } = await boot();
    const doc = await created(instance);
    for (const field of ["slug", "status"]) {
      const res = await run(["content.update:notes"], { params: { id: doc.id }, body: { [field]: null } }, instance);
      expect(res).toMatchObject({ status: 400, code: "VALIDATION", step: "content.update:notes" });
      expect(res.details?.problems).toEqual([{ path: `$.${field}`, message: "expected string, got null" }]);
    }
    const read = await run(["content.get:notes"], { params: { id: doc.id } }, instance);
    expect(boundaryCast<ContentDocument>(read.result, "host")).toMatchObject({
      slug: "a",
      status: "draft",
      updatedAt: doc.updatedAt,
    });
  });

  it("still allows an absent field, a null on a localized required field and a null on an optional field", async () => {
    const { instance } = await boot();
    const doc = await created(instance);
    const absent = await run(
      ["content.update:notes"],
      { params: { id: doc.id }, body: { status: "published" } },
      instance,
    );
    expect(absent.status).toBe(200);
    const localized = await run(["content.update:notes"], { params: { id: doc.id }, body: { title: null } }, instance);
    expect(localized.status).toBe(200);
    expect(boundaryCast<ContentDocument>(localized.result, "host").title).toBeNull();
    const optional = await run(["content.set:settings"], { body: { title: "T" } }, instance);
    expect(optional.status).toBe(200);
    const cleared = await run(
      ["content.update:settings"],
      { params: { id: boundaryCast<ContentDocument>(optional.result, "host").id }, body: { title: null } },
      instance,
    );
    expect(cleared.status).toBe(200);
  });

  const updateProperties = (instance: unknown) => {
    const update = module.describe!(instance).update;
    const input = (typeof update === "function" ? update("notes") : update).input;
    return { properties: boundaryCast<Record<string, unknown>>(input?.properties, "host"), required: input?.required };
  };
  const allowsNull = (schema: unknown): boolean => JSON.stringify(schema).includes('"null"');

  it("keeps every field nullable in the update schema when switched off", async () => {
    const { instance } = await boot({ rejectNullRequired: false });
    for (const field of ["slug", "title", "status"])
      expect(allowsNull(updateProperties(instance).properties[field]), field).toBe(true);
  });

  it("describes update input without null for required fields that are not localized, and with null for the others", async () => {
    const { instance } = await boot();
    const input = updateProperties(instance);
    expect(allowsNull(input.properties.slug)).toBe(false);
    expect(allowsNull(input.properties.status)).toBe(false);
    expect(allowsNull(input.properties.title)).toBe(true);
    expect(input.required).toBeUndefined();
    const set = module.describe!(instance).set;
    expect((typeof set === "function" ? set("notes") : set).input?.required).toEqual(["slug", "title", "status"]);
  });
});

describe("content/default: locale codes", () => {
  const localized = { notes: { kind: "multi", fields: { title: { type: "text", localized: true } } } };
  const plain = { notes: { kind: "multi", fields: { title: "text" } } };

  it("refuses a code outside the pattern at boot when a field is localized, naming the code", async () => {
    await expect(boot({ types: localized, locales: ["de", "de.CH"], defaultLocale: "de" })).rejects.toThrow(/de\.CH/);
  });

  it("refuses a code outside the pattern at boot when no field is localized, naming the code", async () => {
    await expect(boot({ types: plain, locales: ["de", "de.CH"], defaultLocale: "de" })).rejects.toThrow(/de\.CH/);
    await expect(boot({ types: plain, locales: ["de", "en"], defaultLocale: "de CH" })).rejects.toThrow(/de CH/);
  });

  it("boots codes with a region without a localized field and without a warning", async () => {
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (message: string) => void warnings.push(message) };
    await boot({ types: plain, locales: ["de-CH", "de_AT"], defaultLocale: "de-CH" }, logger);
    expect(warnings).toEqual([]);
  });

  it("leaves a collision between de-CH and de_CH alone when no field is localized", async () => {
    await boot({ types: plain, locales: ["de-CH", "de_CH"], defaultLocale: "de-CH" });
  });

  it("refuses de-CH next to de_CH and next to de-ch at boot when a field is localized, naming both", async () => {
    await expect(boot({ types: localized, locales: ["de-CH", "de_CH"], defaultLocale: "de-CH" })).rejects.toThrow(
      /"de-CH" and "de_CH"/,
    );
    await expect(boot({ types: localized, locales: ["de-CH", "de-ch"], defaultLocale: "de-CH" })).rejects.toThrow(
      /"de-CH" and "de-ch"/,
    );
  });

  it("boots de-CH with a localized field and keeps the code in the model", async () => {
    const { instance, db } = await boot({ types: localized, locales: ["de-CH", "fr-CH"], defaultLocale: "de-CH" });
    const res = await run(
      ["content.create:notes"],
      { body: { title: "Grüezi" }, query: { locale: "de-CH" } },
      instance,
    );
    expect(res.status).toBe(200);
    const row = await db.findOne<Document>("notes", { id: boundaryCast<ContentDocument>(res.result, "host").id });
    expect(row.ok && row.value).toMatchObject({ title__de_CH: "Grüezi" });
  });
});

describe("content/default: list?sortable=", () => {
  async function seeded(arg: string) {
    const { instance } = await boot();
    for (const [slug, title] of [
      ["b", "Beta"],
      ["a", "Alpha"],
      ["c", "Gamma"],
    ] as const)
      await run(["content.create:notes"], { body: { slug, title, status: "draft" } }, instance);
    return { instance, step: `content.list:notes${arg}` };
  }
  const slugs = (res: RunResult): string[] =>
    boundaryCast<{ items: Array<{ slug: string }> }>(res.result, "host").items.map((i) => i.slug);

  it("answers a sort inside the list, ascending and descending", async () => {
    const { instance, step } = await seeded("?sortable=slug,createdAt");
    expect(slugs(await run([step], { query: { sort: "slug" } }, instance))).toEqual(["a", "b", "c"]);
    expect(slugs(await run([step], { query: { sort: "-slug" } }, instance))).toEqual(["c", "b", "a"]);
    expect((await run([step], { query: { sort: "createdAt" } }, instance)).status).toBe(200);
  });

  it("answers 400 VALIDATION for a sort outside the list and 200 without a sort", async () => {
    const { instance, step } = await seeded("?sortable=slug");
    const outside = await run([step], { query: { sort: "title" } }, instance);
    expect(outside).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(outside.details?.problems).toEqual([expect.objectContaining({ path: "$.sort" })]);
    expect((await run([step], {}, instance)).status).toBe(200);
  });

  it("refuses a sort outside the list inside the step too, when it is called without the runner", async () => {
    const { instance } = await seeded("");
    const list = module.steps!(instance).list("notes?sortable=slug");
    const failed = await list(createContext({ trigger: { kind: "http", name: "t" }, payload: { sort: "title" } }));
    expect(failed).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
  });

  it("allows the system fields id, createdAt and updatedAt when they are listed, and only then", async () => {
    const { instance, step } = await seeded("?sortable=id,createdAt,updatedAt");
    for (const sort of ["id", "-createdAt", "updatedAt"])
      expect((await run([step], { query: { sort } }, instance)).status, sort).toBe(200);
    const narrow = await run(["content.list:notes?sortable=slug"], { query: { sort: "id" } }, instance);
    expect(narrow).toMatchObject({ status: 400, code: "VALIDATION" });
    const direct = module.steps!(instance).list("notes?sortable=slug");
    expect(
      await direct(createContext({ trigger: { kind: "http", name: "t" }, payload: { sort: "-createdAt" } })),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
  });

  it("keeps today's behaviour without sortable: any field of the type sorts", async () => {
    const { instance } = await seeded("");
    expect(slugs(await run(["content.list:notes"], { query: { sort: "-slug" } }, instance))).toEqual(["c", "b", "a"]);
    expect((await run(["content.list:notes"], { query: { sort: "nope" } }, instance)).status).toBe(400);
  });

  it("fails to build the step with step-argument when sortable names an unknown field or none", async () => {
    const { instance } = await boot();
    const steps = module.steps!(instance);
    for (const arg of ["notes?sortable=slug,nope", "notes?sortable="]) {
      let caught: unknown;
      try {
        steps.list(arg);
      } catch (error) {
        caught = error;
      }
      expect(caught, arg).toBeInstanceOf(KestrelBootError);
      expect(caught, arg).toMatchObject({ code: "step-argument", module: "content/default" });
    }
  });

  it("does not treat sortable as a fixed filter", async () => {
    const { instance, step } = await seeded("?sortable=slug");
    expect(slugs(await run([step], {}, instance))).toHaveLength(3);
  });

  it("describes sort with an enum of the listed fields in both directions", async () => {
    const { instance } = await boot();
    const list = module.describe!(instance).list;
    const query = boundaryCast<{ sort: unknown }>(
      (typeof list === "function" ? list("notes?sortable=slug,id") : list).query,
      "host",
    );
    expect(query.sort).toMatchObject({ type: "string", enum: ["slug", "-slug", "id", "-id"] });
    const open = module.describe!(instance).list;
    expect(
      boundaryCast<{ sort: Record<string, unknown> }>((typeof open === "function" ? open("notes") : open).query, "host")
        .sort.enum,
    ).toBeUndefined();
  });

  it("refuses a model with a field named sortable or filter at boot, naming the type and the field", async () => {
    for (const name of ["sortable", "filter"]) {
      const types = { rows: { kind: "multi", fields: { [name]: "text", title: "text" } } };
      await expect(boot({ types })).rejects.toThrow(new RegExp(`field name "${name}" of "rows" is reserved`));
    }
  });
});

describe("content/default: atomicSafe is pinned", () => {
  it("every step is atomic-safe", async () => {
    const { instance } = await boot();
    const describeMap = module.describe!(instance);
    for (const [name, description] of Object.entries(describeMap)) {
      const resolved = typeof description === "function" ? description("x") : description;
      expect(resolved.atomicSafe, `${name}.atomicSafe`).toBe(true);
    }
  });
});

describe("content/default: write steps take ?expectedUpdatedAt", () => {
  const created = async (instance: unknown) =>
    boundaryCast<ContentDocument>(
      (await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance)).result,
      "host",
    );

  it("update answers 409 with reason stale for an outdated value and writes with the current one", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    const theirs = await run(
      ["content.update:notes"],
      { params: { id: read.id }, body: { status: "published" } },
      instance,
    );
    const stale = await run(
      ["content.update:notes"],
      { params: { id: read.id }, body: { title: "B" }, query: { expectedUpdatedAt: String(read.updatedAt) } },
      instance,
    );
    expect(stale.status).toBe(409);
    expect(stale.code).toBe("CONFLICT");
    expect(stale.details).toEqual({
      reason: "stale",
      updatedAt: boundaryCast<ContentDocument>(theirs.result, "host").updatedAt,
    });
    const current = String(boundaryCast<ContentDocument>(theirs.result, "host").updatedAt);
    const mine = await run(
      ["content.update:notes"],
      { params: { id: read.id }, body: { title: "B" }, query: { expectedUpdatedAt: current } },
      instance,
    );
    expect(mine.status).toBe(200);
    expect(boundaryCast<ContentDocument>(mine.result, "host")).toMatchObject({ title: "B", status: "published" });
  });

  it("set answers 409 for an outdated value and 409 with updatedAt null for a single that was never stored", async () => {
    const { instance } = await boot();
    const never = await run(
      ["content.set:settings"],
      { body: { title: "A" }, query: { expectedUpdatedAt: "1" } },
      instance,
    );
    expect(never.status).toBe(409);
    expect(never.details).toEqual({ reason: "stale", updatedAt: null });
    const first = boundaryCast<ContentDocument>(
      (await run(["content.set:settings"], { body: { title: "A" } }, instance)).result,
      "host",
    );
    await run(["content.set:settings"], { body: { title: "B" } }, instance);
    const stale = await run(
      ["content.set:settings"],
      { body: { title: "C" }, query: { expectedUpdatedAt: String(first.updatedAt) } },
      instance,
    );
    expect(stale.status).toBe(409);
  });

  it("removeTranslation answers 409 for an outdated value", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    await run(
      ["content.update:notes"],
      { params: { id: read.id }, body: { title: "A-en" }, query: { locale: "en" } },
      instance,
    );
    const stale = await run(
      ["content.removeTranslation:notes"],
      { params: { id: read.id }, query: { locale: "en", expectedUpdatedAt: String(read.updatedAt) } },
      instance,
    );
    expect(stale.status).toBe(409);
    expect(stale.details).toMatchObject({ reason: "stale" });
  });

  it("refuses a value that is not a non-negative integer with 400 VALIDATION", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    for (const value of ["abc", "1.5", "-1"]) {
      const res = await run(
        ["content.update:notes"],
        { params: { id: read.id }, body: { title: "B" }, query: { expectedUpdatedAt: value } },
        instance,
      );
      expect(res.status, value).toBe(400);
      expect(res.code, value).toBe("VALIDATION");
    }
  });

  it("describes the query parameter and the 409 on set, update and removeTranslation", async () => {
    const { instance } = await boot();
    const writes = Object.entries(module.describe!(instance)).filter(([name]) =>
      ["set", "update", "removeTranslation"].includes(name),
    );
    expect(writes).toHaveLength(3);
    for (const [name, description] of writes) {
      const resolved =
        typeof description === "function" ? description(name === "set" ? "settings" : "notes") : description;
      expect(resolved.query?.expectedUpdatedAt, name).toMatchObject({ type: "integer", minimum: 0 });
      expect(resolved.errors?.[409], name).toMatch(/expectedUpdatedAt/);
    }
  });
});

describe("content/default: write steps with expectedUpdatedAt=required", () => {
  const created = async (instance: unknown) =>
    boundaryCast<ContentDocument>(
      (await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance)).result,
      "host",
    );

  it("answers 400 VALIDATION naming the parameter when a write comes without it, and writes nothing", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    const translated = boundaryCast<ContentDocument>(
      (
        await run(
          ["content.update:notes"],
          { params: { id: read.id }, body: { title: "A-en" }, query: { locale: "en" } },
          instance,
        )
      ).result,
      "host",
    );
    const calls: Array<[string, Record<string, unknown>]> = [
      ["content.update:notes?expectedUpdatedAt=required", { params: { id: read.id }, body: { title: "B" } }],
      ["content.set:settings?expectedUpdatedAt=required", { body: { title: "B" } }],
      [
        "content.removeTranslation:notes?expectedUpdatedAt=required",
        { params: { id: read.id }, query: { locale: "en" } },
      ],
    ];
    for (const [step, input] of calls) {
      const res = await run([step], input, instance);
      expect(res, step).toMatchObject({
        status: 400,
        code: "VALIDATION",
        details: { problems: [{ path: "$.expectedUpdatedAt", message: "is required" }] },
      });
      expect(res.error, step).toContain("expectedUpdatedAt");
    }
    const stored = await run(["content.get:notes"], { params: { id: read.id } }, instance);
    expect(boundaryCast<ContentDocument>(stored.result, "host")).toMatchObject({
      title: "A",
      updatedAt: translated.updatedAt,
    });
    expect((await run(["content.get:settings"], {}, instance)).result).not.toHaveProperty("id");
  });

  it("writes with the current value and answers 409 with a stale one, as without the argument", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    const step = "content.update:notes?expectedUpdatedAt=required";
    const mine = await run(
      [step],
      { params: { id: read.id }, body: { title: "B" }, query: { expectedUpdatedAt: String(read.updatedAt) } },
      instance,
    );
    expect(mine.status).toBe(200);
    const stale = await run(
      [step],
      { params: { id: read.id }, body: { title: "C" }, query: { expectedUpdatedAt: String(read.updatedAt) } },
      instance,
    );
    expect(stale).toMatchObject({ status: 409, details: { reason: "stale" } });
  });

  it("marks the parameter required in the description, and leaves it optional without the argument", async () => {
    const { instance } = await boot();
    const described = module.describe!(instance);
    for (const name of ["set", "update", "removeTranslation"] as const) {
      const describe = described[name];
      if (typeof describe !== "function") throw new Error(`${name} is not a factory`);
      const type = name === "set" ? "settings" : "notes";
      const required = describe(`${type}?expectedUpdatedAt=required`);
      expect(required.requiredQuery, name).toEqual(["expectedUpdatedAt"]);
      expect(required.errors?.[400], name).toContain("missing expectedUpdatedAt");
      expect(describe(type).requiredQuery, name).toBeUndefined();
    }
  });

  it("refuses at boot any other argument after the type", async () => {
    const { instance } = await boot();
    for (const step of [
      "content.update:notes?expectedUpdatedAt=optional",
      "content.set:settings?status=draft",
      "content.removeTranslation:notes?expectedUpdatedAt=required&locale=en",
    ]) {
      expect(() => run([step], {}, instance), step).toThrow("expectedUpdatedAt=required");
    }
  });
});

describe("content/default: expect", () => {
  const created = async (instance: unknown) =>
    boundaryCast<ContentDocument>(
      (await run(["content.create:notes"], { body: { slug: "a", title: "A", status: "draft" } }, instance)).result,
      "host",
    );

  it("answers 400 VALIDATION naming the parameter when a run comes without it", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    const res = await run(["content.expect:notes"], { params: { id: read.id } }, instance);
    expect(res).toMatchObject({
      status: 400,
      code: "VALIDATION",
      details: { problems: [{ path: "$.expectedUpdatedAt", message: "is required" }] },
    });
  });

  it("lets a run with the stored value pass and writes nothing", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    const res = await run(
      ["content.expect:notes", "content.get:notes"],
      { params: { id: read.id }, query: { expectedUpdatedAt: String(read.updatedAt) } },
      instance,
    );
    expect(res.status).toBe(200);
    expect(boundaryCast<ContentDocument>(res.result, "host").updatedAt).toBe(read.updatedAt);
  });

  it("answers 409 with the stored value for a stale one and 404 for a document that is gone", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    await run(["content.update:notes"], { params: { id: read.id }, body: { title: "B" } }, instance);
    const stale = await run(
      ["content.expect:notes"],
      { params: { id: read.id }, query: { expectedUpdatedAt: String(read.updatedAt) } },
      instance,
    );
    expect(stale).toMatchObject({ status: 409, code: "CONFLICT", details: { reason: "stale" } });
    const gone = await run(
      ["content.expect:notes"],
      { params: { id: "00000000-0000-4000-8000-000000000000" }, query: { expectedUpdatedAt: "1" } },
      instance,
    );
    expect(gone.status).toBe(404);
  });

  it("declares the parameter required, and refuses a single type at boot", async () => {
    const { instance } = await boot();
    const describe = module.describe!(instance).expect;
    if (typeof describe !== "function") throw new Error("expect is not a factory");
    expect(describe("notes").requiredQuery).toEqual(["expectedUpdatedAt"]);
    expect(() => run(["content.expect:settings"], {}, instance)).toThrow("single type");
  });

  it("with optional lets a run without the parameter pass and still refuses a stale or a malformed value", async () => {
    const { instance } = await boot();
    const read = await created(instance);
    const step = "content.expect:notes?optional";
    expect((await run([step], { params: { id: read.id } }, instance)).status).toBe(200);
    expect(
      (await run([step], { params: { id: read.id }, query: { expectedUpdatedAt: String(read.updatedAt) } }, instance))
        .status,
    ).toBe(200);
    const changed = boundaryCast<ContentDocument>(
      (await run(["content.update:notes"], { params: { id: read.id }, body: { title: "B" } }, instance)).result,
      "host",
    );
    expect(
      await run([step], { params: { id: read.id }, query: { expectedUpdatedAt: String(read.updatedAt) } }, instance),
    ).toMatchObject({ status: 409, code: "CONFLICT", details: { reason: "stale", updatedAt: changed.updatedAt } });
    for (const malformed of ["", "yesterday"])
      expect(
        await run([step], { params: { id: read.id }, query: { expectedUpdatedAt: malformed } }, instance),
        malformed,
      ).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(
      await run(
        [step],
        { params: { id: "00000000-0000-4000-8000-000000000000" }, query: { expectedUpdatedAt: "1" } },
        instance,
      ),
    ).toMatchObject({ status: 404 });
  });

  it("declares the parameter with optional and does not require it, and refuses any other argument at boot", async () => {
    const { instance } = await boot();
    const describe = module.describe!(instance).expect;
    if (typeof describe !== "function") throw new Error("expect is not a factory");
    expect(describe("notes?optional")).toMatchObject({
      summary: expect.stringContaining("; a run without expectedUpdatedAt passes;") as unknown,
      query: { expectedUpdatedAt: { type: "integer" } },
    });
    expect(describe("notes?optional").requiredQuery).toBeUndefined();
    expect(() => run(["content.expect:settings?optional"], {}, instance)).toThrow("single type");
    for (const argument of ["optional=true", "expectedUpdatedAt=required", "optional&strict", ""]) {
      expect(() => run([`content.expect:notes?${argument}`], {}, instance), argument).toThrow(
        `content.expect:notes?${argument}: after the type it takes optional, which lets a run without expectedUpdatedAt pass, and nothing else; write content.expect:notes?optional, or content.expect:notes to require the parameter`,
      );
    }
  });
});

describe("content/default: set with expectedUpdatedAt=0", () => {
  it("creates a single that was never stored and answers 409 with the stored updatedAt once it is", async () => {
    const { instance } = await boot();
    const first = await run(
      ["content.set:settings?expectedUpdatedAt=required"],
      { body: { title: "A" }, query: { expectedUpdatedAt: "0" } },
      instance,
    );
    expect(first.status).toBe(200);
    const stored = boundaryCast<ContentDocument>(first.result, "host");
    expect(stored).toMatchObject({ title: "A", id: singleId("settings") });
    const again = await run(
      ["content.set:settings"],
      { body: { title: "B" }, query: { expectedUpdatedAt: "0" } },
      instance,
    );
    expect(again).toMatchObject({
      status: 409,
      code: "CONFLICT",
      details: { reason: "stale", updatedAt: stored.updatedAt },
    });
    expect(
      boundaryCast<ContentDocument>((await run(["content.get:settings"], {}, instance)).result, "host"),
    ).toMatchObject({ title: "A" });
  });

  it("lets one of two first saves at the same time create the single and answers the other 409", async () => {
    const { instance, db } = await boot();
    const saves = await Promise.all(
      ["A", "B"].map((title) =>
        run(["content.set:settings"], { body: { title }, query: { expectedUpdatedAt: "0" } }, instance),
      ),
    );
    expect(saves.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await db.count("settings", {})).toEqual({ ok: true, value: 1 });
  });

  it("keeps one stored single when two first saves without a precondition meet, the later writing over the earlier", async () => {
    const { instance, db } = await boot();
    const saves = await Promise.all(
      ["A", "B"].map((title) => run(["content.set:settings"], { body: { title } }, instance)),
    );
    expect(saves.map((res) => res.status)).toEqual([200, 200]);
    expect(await db.count("settings", {})).toEqual({ ok: true, value: 1 });
  });
});

describe("content/default: step arguments the content model does not know", () => {
  const persistence = defineModule({
    name: "persistence/fake",
    provides: [PERSISTENCE],
    requires: [],
    configSchema: z.object({}).strict(),
    async setup() {
      return createFakePersistence();
    },
  });
  const model = {
    ...PUBLISH_MODEL,
    types: {
      ...PUBLISH_MODEL.types,
      levels: { kind: "multi", fields: { rank: { type: "enum", options: ["1", "2"] }, label: "text" } },
    },
  };
  const inputFor = (steps: string[]) => ({
    config: {
      modules: [{ use: "./persistence-fake.ts" }, { use: "@michaelthielemann/kestrel-content-default", config: model }],
      triggers: [],
    },
    modules: { "./persistence-fake.ts": persistence, "@michaelthielemann/kestrel-content-default": module },
    pipelines: steps.map((step, i) => definePipeline({ name: `p${i}`, steps: [step] })),
    logger: silentLogger,
  });
  const bootWith = async (steps: string[]) => {
    const input = inputFor(steps);
    const check = await checkBoot(input, { setup: "all" });
    const kestrel = check.errors.length === 0 ? await bootKestrel(input) : undefined;
    return { check, kestrel };
  };

  it("reports a problem per step with an unknown type, field or option, naming the pipeline and the step", async () => {
    const steps = [
      "content.list:pagse",
      "content.get:pagse",
      "content.create:pagse",
      "content.list:pages?staus=published",
      "content.list:pages?status=publishd",
    ];
    const { check } = await bootWith(steps);
    expect(check.errors.map((e) => [e.code, e.pipeline, e.step])).toEqual(
      steps.map((step, i) => ["step-argument", `p${i}`, step]),
    );
    expect(check.errors[0]?.reason).toContain('content.list:pagse: the content model has no type "pagse"');
    expect(check.errors[3]?.reason).toContain('"pages" has no field "staus"');
    expect(check.errors[4]?.reason).toContain('"pages.status" has no option "publishd" (draft, published)');
    for (const step of steps) await expect(bootKestrel(inputFor([step]))).rejects.toThrow(KestrelBootError);
  });

  it("refuses to boot a list whose sortable names an unknown field, as a step-argument problem", async () => {
    const input = {
      config: {
        modules: [
          { use: "./persistence-fake.ts" },
          { use: "@michaelthielemann/kestrel-content-default", config: model },
        ],
        triggers: [],
      },
      modules: { "./persistence-fake.ts": persistence, "@michaelthielemann/kestrel-content-default": module },
      pipelines: [definePipeline({ name: "p", steps: ["content.list:pages?sortable=title,nope"] })],
      logger: silentLogger,
    };
    const checked = await checkBoot(input, { setup: "all" });
    expect(checked.errors).toEqual([expect.objectContaining({ code: "step-argument", pipeline: "p" })]);
    expect(checked.errors[0]?.reason).toContain('"nope"');
  });

  it("reads a never-stored single on an instance booted with validateOutput, and the stored one after content.set", async () => {
    const withSingle = {
      ...model,
      types: { ...model.types, settings: { kind: "single", fields: { title: { type: "text" } } } },
    };
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "./persistence-fake.ts" },
          { use: "@michaelthielemann/kestrel-content-default", config: withSingle },
        ],
        triggers: [],
      },
      modules: { "./persistence-fake.ts": persistence, "@michaelthielemann/kestrel-content-default": module },
      pipelines: [
        definePipeline({ name: "read", steps: ["content.get:settings"] }),
        definePipeline({ name: "store", steps: ["content.set:settings"] }),
      ],
      logger: silentLogger,
      validateOutput: true,
    });
    const trigger = { kind: "http" as const, name: "test" };
    const empty = await kestrel.run("read", { trigger });
    expect([empty.status, empty.result]).toEqual([200, { title: null, _translations: { de: false, en: false } }]);
    expect((await kestrel.run("store", { trigger, body: { title: "My Site" } })).status).toBe(200);
    const stored = await kestrel.run("read", { trigger });
    expect(stored.status).toBe(200);
    expect(boundaryCast<ContentDocument>(stored.result, "host").title).toBe("My Site");
    await kestrel.stop();
  });

  it("accepts known types, fields and options, system fields, fallback and an option that looks like a number", async () => {
    const steps = [
      "content.list:pages?status=published",
      "content.get:pages?fallback=true",
      "content.list:pages?id=x&createdAt=1&updatedAt=2",
      "content.list:levels?rank=1",
      "content.list:pages?sortable=title,id",
      "content.list:pages?status=published&sortable=updatedAt",
      "content.update:pages",
      "content.removeTranslation:pages",
      "content.validate:levels",
    ];
    const { check, kestrel } = await bootWith(steps);
    expect(check.errors).toEqual([]);
    await kestrel?.stop();
  });
});

describe("content/default step descriptions", () => {
  function getDescription(descriptions: Record<string, unknown>, arg: string): StepDescription {
    return boundaryCast<(a: string) => StepDescription>(descriptions.get, "host")(arg);
  }

  it("declares id and timestamps of a single's get output as optional, since a never-stored single has none", async () => {
    const { instance } = await boot();
    const descriptions = module.describe?.(instance) ?? {};
    const output = getDescription(descriptions, "settings").output;
    expect(output?.type).toBe("object");
    expect(output?.required).toEqual([]);
    expect(Object.keys(boundaryCast<Record<string, unknown>>(output?.properties, "host"))).toEqual([
      "id",
      "createdAt",
      "updatedAt",
      "title",
      "_locales",
      "_translations",
    ]);
  });

  it("requires id and timestamps in the get output of a collection and of a single read through a fixed filter", async () => {
    const { instance } = await boot();
    const descriptions = module.describe?.(instance) ?? {};
    for (const arg of ["notes", "settings?title=x"]) {
      expect(getDescription(descriptions, arg).output?.required).toEqual(["id", "createdAt", "updatedAt"]);
    }
  });

  it("marks exactly the steps that store a document as writes: result plus an input schema or a 409", async () => {
    const { instance } = await boot();
    const descriptions = module.describe?.(instance) ?? {};
    const writes = Object.entries(descriptions)
      .filter(([, entry]) => {
        const description: StepDescription =
          typeof entry === "function"
            ? boundaryCast<(arg: string) => StepDescription>(entry, "host")("notes")
            : boundaryCast<StepDescription>(entry, "host");
        return isContentWrite(description);
      })
      .map(([name]) => name)
      .sort();
    expect(writes).toEqual(["create", "createWithId", "removeTranslation", "set", "update"]);
  });

  it("declares the 409 of markTranslationCurrent and says that the step stores no document", async () => {
    const { instance } = await boot();
    const entry = (module.describe?.(instance) ?? {}).markTranslationCurrent;
    const description = boundaryCast<(a: string) => StepDescription>(entry, "host")("notes");
    expect(Object.keys(description.errors ?? {})).toContain("409");
    expect(description.storesDocument).toBe(false);
    expect(description.writes).toEqual(["result"]);
  });
});

describe("content/default translation state steps", () => {
  async function seeded() {
    const { instance } = await boot();
    const created = await run(
      ["content.create:notes"],
      { body: { slug: "a", title: "Hallo", status: "draft" } },
      instance,
    );
    const id = boundaryCast<ContentDocument>(created.result, "host").id;
    await run(
      ["content.update:notes"],
      { params: { id }, query: { locale: "en" }, body: { title: "Hello" } },
      instance,
    );
    return { instance, id };
  }

  it("translationState answers per locale, and 404 for an unknown document", async () => {
    const { instance, id } = await seeded();
    const res = await run(["content.translationState:notes"], { params: { id } }, instance);
    expect(res.status).toBe(200);
    expect(res.result).toMatchObject({
      id,
      source: "de",
      locales: { de: { translated: true, stale: false }, en: { translated: true, stale: false } },
    });
    expect((await run(["content.translationState:notes"], { params: { id: "missing" } }, instance)).status).toBe(404);
    expect((await run(["content.translationState:notes"], { params: {} }, instance)).status).toBe(400);
  });

  it("translationStates reads a comma-separated id list and refuses none or too many", async () => {
    const { instance, id } = await seeded();
    const res = await run(["content.translationStates:notes"], { query: { ids: `${id},missing` } }, instance);
    expect(res.status).toBe(200);
    expect(boundaryCast<Array<{ id: string }>>(res.result, "host").map((s) => s.id)).toEqual([id]);
    expect((await run(["content.translationStates:notes"], { query: {} }, instance)).status).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => `id${i}`).join(",");
    expect((await run(["content.translationStates:notes"], { query: { ids: many } }, instance)).status).toBe(400);
  });

  it("markTranslationCurrent clears a stale translation and honours the precondition", async () => {
    const { instance, id } = await seeded();
    await run(["content.update:notes"], { params: { id }, body: { title: "Hallo Welt" } }, instance);
    const stale = await run(["content.translationState:notes"], { params: { id } }, instance);
    expect(boundaryCast<{ locales: Record<string, { stale: boolean }> }>(stale.result, "host").locales.en?.stale).toBe(
      true,
    );
    const refused = await run(
      ["content.markTranslationCurrent:notes?expectedUpdatedAt=required"],
      { params: { id }, query: { locale: "en" } },
      instance,
    );
    expect(refused.status).toBe(400);
    const outdated = await run(
      ["content.markTranslationCurrent:notes"],
      { params: { id }, query: { locale: "en", expectedUpdatedAt: "1" } },
      instance,
    );
    expect(outdated.status).toBe(409);
    const read = await run(["content.get:notes"], { params: { id } }, instance);
    const updatedAt = boundaryCast<ContentDocument>(read.result, "host").updatedAt;
    const done = await run(
      ["content.markTranslationCurrent:notes?expectedUpdatedAt=required"],
      { params: { id }, query: { locale: "en", expectedUpdatedAt: String(updatedAt) } },
      instance,
    );
    expect(done.status).toBe(200);
    expect(boundaryCast<{ locales: Record<string, { stale: boolean }> }>(done.result, "host").locales.en?.stale).toBe(
      false,
    );
  });

  it("refuses a type without a localized field at boot", async () => {
    const { instance } = await boot({ types: { ...MODEL.types, plain: { kind: "multi", fields: { name: "text" } } } });
    expect(() => module.steps?.(instance).translationState?.("plain")).toThrow(/no localized field/);
    expect(() => module.steps?.(instance).translationStates?.("settings")).toThrow(
      /no localized field|only a multi type/,
    );
  });
});
