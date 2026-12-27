import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { boot, definePipeline, type Kestrel, type PipelineDefinition } from "@michaelthielemann/kestrel";
import { sessionStepDescriptions } from "@michaelthielemann/kestrel-contracts/helpers/session";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));
const SESSION_STEPS = new Set(Object.keys(sessionStepDescriptions).map((name) => `authn.${name}`));

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

interface Refusal {
  reason: string;
  step: string;
  type: string;
  id?: string;
  locale?: string;
  count?: number;
  ids?: string[];
}

interface Single {
  referrers: unknown[];
  refusals?: unknown[];
  translation?: { locale: string; refusals: Refusal[] };
}

interface Variant {
  name: string;
  workflow: boolean;
  statusPerLocale: boolean;
  slugPerLocale: boolean;
  requireTranslatedFields?: false;
}

const variants: Variant[] = [
  { name: "without a workflow", workflow: false, statusPerLocale: true, slugPerLocale: true },
  {
    name: "without a workflow and one status for all locales",
    workflow: false,
    statusPerLocale: false,
    slugPerLocale: true,
  },
  { name: "with a workflow per locale", workflow: true, statusPerLocale: true, slugPerLocale: true },
  { name: "with a workflow that is not per locale", workflow: true, statusPerLocale: false, slugPerLocale: true },
  {
    name: "with one slug and one status for all locales",
    workflow: false,
    statusPerLocale: false,
    slugPerLocale: false,
  },
  {
    name: "with one slug and no required translated fields",
    workflow: false,
    statusPerLocale: false,
    slugPerLocale: false,
    requireTranslatedFields: false,
  },
];

const WRITE = /^content\.(create|createWithId|update|removeTranslation):pages/;

function askingWorkflow(pipeline: PipelineDefinition): PipelineDefinition {
  const site = "site.translationRefusals:pages?deletedBy=deletePageTranslation";
  return definePipeline({
    name: pipeline.name,
    steps: pipeline.steps.flatMap((entry) =>
      entry === site ? ["workflow.translationRefusals:pages?deletedBy=deletePageTranslation", entry] : [entry],
    ),
  });
}

function guardedByWorkflow(pipeline: PipelineDefinition): PipelineDefinition {
  return definePipeline({
    name: pipeline.name,
    steps: pipeline.steps.map((entry) => {
      if (typeof entry === "string" || !("atomic" in entry)) return entry;
      const write = entry.atomic.find((spec) => WRITE.test(spec));
      if (write === undefined) return entry;
      const judge = entry.atomic.findIndex((spec) => spec.startsWith("content.complete:pages"));
      const guard = write.startsWith("content.removeTranslation")
        ? "workflow.guard:pages?write=removeTranslation"
        : "workflow.guard:pages";
      const at = judge < 0 ? entry.atomic.indexOf(write) : judge;
      return { atomic: [...entry.atomic.slice(0, at), guard, ...entry.atomic.slice(at)] };
    }),
  });
}

async function bootExample(
  variant: Variant,
  dataDir: string,
  changed: PipelineDefinition[] = [],
  database = ":memory:",
  reservedPaths: string[] = [],
  tree = { home: "home", maxDepth: 3 },
): Promise<Kestrel> {
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    triggers: [
      ...loaded.triggers,
      { http: "POST /admin/pages/:id/transitions/publish", pipeline: "transitionPagePublish" },
    ],
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Record<string, unknown>>(m.config, "host");
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
        return { ...m, config: { ...own, file: database } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
        return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      if (m.use === "@michaelthielemann/kestrel-workflow-default")
        return {
          ...m,
          config: { collections: { news: "default", ...(variant.workflow ? { pages: "default" } : {}) } },
        };
      if (m.use === "@michaelthielemann/kestrel-site-default") {
        const site = boundaryCast<{ routes: { pages: Record<string, unknown> }; reservedPaths: string[] }>(own, "host");
        const pages = {
          ...site.routes.pages,
          ...(variant.requireTranslatedFields === false ? { requireTranslatedFields: false } : {}),
        };
        return {
          ...m,
          config: {
            ...own,
            maxDepth: tree.maxDepth,
            routes: { pages: { ...pages, home: tree.home } },
            reservedPaths: [...site.reservedPaths, ...reservedPaths],
          },
        };
      }
      if (m.use === "@michaelthielemann/kestrel-content-default") {
        const content = boundaryCast<{ types: Record<string, { fields: Record<string, Record<string, unknown>> }> }>(
          own,
          "host",
        );
        const { completeWhen, ...pages } = boundaryCast<{
          completeWhen?: unknown;
          fields: Record<string, Record<string, unknown>>;
        }>(content.types.pages, "host");
        const status = { ...pages.fields.status, localized: variant.statusPerLocale };
        const slug = { ...pages.fields.slug, localized: variant.slugPerLocale };
        return {
          ...m,
          config: {
            ...own,
            types: {
              ...content.types,
              pages: {
                ...pages,
                ...(variant.statusPerLocale ? { completeWhen } : {}),
                fields: { ...pages.fields, slug, status },
              },
            },
          },
        };
      }
      return m;
    }),
  };
  const publish = definePipeline({
    name: "transitionPagePublish",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.publish",
      "validate.check:pages.body",
      "validate.sanitize:pages.body",
      {
        atomic: [
          variant.workflow ? "workflow.apply:pages?transition=publish" : "content.update:pages",
          "site.indexPath:pages",
        ],
      },
      "site.announcePaths",
    ],
  });
  const replaced = new Map(changed.map((pipeline) => [pipeline.name, pipeline]));
  const shipped = (await loadPipelines(root, "pipelines")).map((pipeline) => {
    const own = replaced.get(pipeline.name);
    if (own !== undefined || !variant.workflow) return own ?? pipeline;
    return pipeline.name === "pageReferrers" ? askingWorkflow(pipeline) : guardedByWorkflow(pipeline);
  });
  const named = [...shipped, publish].map((pipeline) =>
    definePipeline({
      name: pipeline.name,
      steps: pipeline.steps.map((step) =>
        typeof step === "string" ? step.replace("home=home", `home=${tree.home}`) : step,
      ),
    }),
  );
  return boot({ config, modules: await loadModules(root, config), pipelines: named, root, validateOutput: true });
}

describe.each(variants)("examples/minimal: what the referrer answer refuses for one translation, $name", (variant) => {
  let kestrel: Kestrel | undefined;
  let dataDir = "";
  let base = "";
  let token = "";
  let slugs = 0;

  const request = async (method: string, path: string, json?: unknown): Promise<Answer> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (json !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${base}${path}`, {
      method,
      headers,
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    return { status: response.status, json: boundaryCast<Record<string, unknown>>(await response.json(), "json") };
  };
  const saved = async (method: string, path: string, json?: unknown): Promise<Record<string, unknown>> => {
    const answer = await request(method, path, json);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.json)}`).toBe(200);
    return answer.json;
  };

  const page = async (extra: Record<string, unknown> = {}, slug?: string): Promise<string> => {
    slugs += 1;
    return String(
      (
        await saved("POST", "/pages", {
          slug: slug ?? `page-${slugs}`,
          title: `Page ${slugs}`,
          status: "draft",
          locale: "de",
          ...extra,
        })
      ).id,
    );
  };
  const translate = async (id: string, slug?: string): Promise<void> => {
    slugs += 1;
    await saved("PATCH", `/pages/${id}`, {
      locale: "en",
      ...(variant.slugPerLocale ? { slug: slug ?? `page-en-${slugs}` } : {}),
      title: `Page ${slugs}`,
      ...(variant.statusPerLocale ? { status: "draft" } : {}),
    });
  };
  const publish = async (id: string): Promise<void> => {
    for (const locale of variant.statusPerLocale ? ["de", "en"] : ["de"]) {
      await saved(
        "POST",
        `/admin/pages/${id}/transitions/publish?locale=${locale}`,
        variant.workflow ? {} : { status: "published", locale },
      );
    }
  };
  const published = async (extra: Record<string, unknown> = {}, slug?: string): Promise<string> => {
    const id = await page(extra, slug === undefined || !variant.slugPerLocale ? slug : `${slug}-de`);
    await translate(id, slug);
    await publish(id);
    return id;
  };

  const answerFor = async (id: string, query = ""): Promise<Single> =>
    boundaryCast<Single>(await saved("GET", `/admin/references/to/pages/${id}${query}`), "json");

  const verdict = async (id: string, locale: string): Promise<Refusal[]> => {
    const single = await answerFor(id, `?locale=${locale}`);
    expect(single.translation?.locale).toBe(locale);
    const refusals = single.translation?.refusals ?? [];
    const deletion = await request("DELETE", `/pages/${id}/translations/${locale}`);
    expect(
      refusals.length === 0,
      `refusals ${JSON.stringify(refusals)}, DELETE ${deletion.status}: ${JSON.stringify(deletion.json)}`,
    ).toBe(deletion.status === 200);
    if (deletion.status !== 200) {
      const details = boundaryCast<{ reason?: string; fields?: Array<{ reason: string }> }>(
        deletion.json.details,
        "json",
      );
      const refused = details.reason ?? details.fields?.[0]?.reason;
      expect(refusals.map((refusal) => refusal.reason)).toContain(refused);
    }
    return refusals;
  };
  const reasons = (refusals: Refusal[]): string[] => [...new Set(refusals.map((refusal) => refusal.reason))].sort();
  const liveRefused = (): string[] => (variant.workflow && variant.statusPerLocale ? ["live"] : []);
  const removalOfEnglish = (): string[] => [
    ...liveRefused(),
    ...(variant.slugPerLocale || variant.requireTranslatedFields === false ? [] : ["translationIncomplete"]),
  ];

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-translations-");
    kestrel = await bootExample(variant, dataDir);
    const started = await kestrel.start();
    base = `http://127.0.0.1:${started.http?.port ?? 0}`;
    token = String((await saved("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("runs no refusing step in the shipped translation delete that the answer does not cover", () => {
    const refusing = kestrel
      ?.describe()
      .pipelines.find((pipeline) => pipeline.name === "deletePageTranslation")
      ?.steps.filter((step) => !SESSION_STEPS.has(step.spec) && step.description.errors?.[409] !== undefined)
      .map((step) => step.spec);
    expect(refusing).toEqual([
      ...(variant.workflow ? ["workflow.guard:pages?write=removeTranslation"] : []),
      "content.removeTranslation:pages",
      "site.indexPath:pages",
    ]);
  });

  it("refuses nothing for a draft translation nothing depends on", async () => {
    const id = await page();
    await translate(id);
    expect(await verdict(id, "en")).toEqual([]);
  });

  it("names the last translation", async () => {
    const id = await page();
    expect(await verdict(id, "de")).toEqual([
      { reason: "lastTranslation", step: "content.removeTranslation:pages", type: "pages", id, locale: "de" },
    ]);
  });

  it("names a live translation only where the workflow keeps its state per locale", async () => {
    const id = await published();
    const refusals = await verdict(id, "en");
    expect(reasons(refusals)).toEqual(removalOfEnglish());
    for (const refusal of refusals)
      expect(refusal).toEqual({
        reason: refusal.reason,
        step: refusal.reason === "live" ? "workflow.guard:pages?write=removeTranslation" : "site.indexPath:pages",
        type: "pages",
        id,
        locale: "en",
      });
  });

  it("counts the published pages below that would lose their address, with the first five in path order", async () => {
    const parent = await published();
    const children = new Map<string, string>();
    for (const slug of ["g", "c", "a", "f", "b", "e", "d"]) {
      slugs += 1;
      children.set(slug, await published({ parent }, `child-${slug}-${slugs}`));
    }
    const refusals = await verdict(parent, "en");
    if (!variant.slugPerLocale) {
      expect(reasons(refusals)).toEqual(removalOfEnglish());
      return;
    }
    expect(reasons(refusals)).toEqual([...liveRefused(), "publishedBelowLosePath"].sort());
    expect(refusals.find((refusal) => refusal.reason === "publishedBelowLosePath")).toEqual({
      reason: "publishedBelowLosePath",
      step: "site.indexPath:pages",
      type: "pages",
      locale: "en",
      count: 7,
      ids: ["a", "b", "c", "d", "e"].map((slug) => children.get(slug)),
    });
  });

  it("names a default-locale translation that would stay live without a slug", async () => {
    const id = await published();
    const refusals = await verdict(id, "de");
    const missing = !variant.statusPerLocale && variant.slugPerLocale;
    expect(reasons(refusals)).toEqual(missing ? ["ownSlugMissing"] : liveRefused());
    if (missing)
      expect(refusals).toEqual([
        { reason: "ownSlugMissing", step: "site.indexPath:pages", type: "pages", id, locale: "de" },
      ]);
  });

  it("says nothing about a translation without a locale asked, or one the page does not have", async () => {
    const id = await page();
    expect(await answerFor(id)).not.toHaveProperty("translation");
    expect(await answerFor(id, "?locale=en")).not.toHaveProperty("translation");
  });
});

describe("examples/minimal: a translation of a page under a path reserved after it was saved", () => {
  it("names the reserved path the delete answers with", async () => {
    const dataDir = tempDir("kestrel-minimal-translations-");
    const database = join(dataDir, "content.db");
    const call = async (kestrel: Kestrel, name: string, input: Record<string, unknown>) =>
      kestrel.run(name, { trigger: { kind: "http", name: "test" }, ...input });
    const session = async (kestrel: Kestrel) => {
      const login = await call(kestrel, "login", {
        body: { username: "admin", password: "kestrel-demo" },
        payload: { username: "admin", password: "kestrel-demo" },
      });
      return { authorization: `Bearer ${boundaryCast<{ token: string }>(login.result, "json").token}` };
    };
    const before = await bootExample(variants[0]!, dataDir, [], database);
    const headers = await session(before);
    const body = { slug: "shop", title: "Shop", status: "draft", locale: "de" };
    const { id } = boundaryCast<{ id: string }>(
      (await call(before, "createPage", { headers, body, payload: body })).result,
      "json",
    );
    const english = { locale: "en", slug: "shop", title: "Shop", status: "draft" };
    expect(
      (await call(before, "updatePage", { headers, params: { id }, body: english, payload: english })).status,
    ).toBe(200);
    await before.stop();

    const after = await bootExample(variants[0]!, dataDir, [], database, ["/shop"]);
    const again = await session(after);
    const answer = await call(after, "pageReferrers", {
      headers: again,
      params: { id },
      payload: { locale: "en" },
      query: { locale: "en" },
    });
    const { translation } = boundaryCast<{ translation: { refusals: Refusal[] } }>(answer.result, "json");
    expect([...new Set(translation.refusals.map((refusal) => refusal.reason))]).toEqual(["reserved"]);
    expect(translation.refusals[0]).toEqual({
      reason: "reserved",
      step: "site.indexPath:pages",
      type: "pages",
      locale: "de",
      count: 1,
      ids: [id],
    });
    const deletion = await call(after, "deletePageTranslation", { headers: again, params: { id, locale: "en" } });
    expect(deletion.status).toBe(400);
    expect(deletion.details).toMatchObject({ fields: [{ reason: "reserved" }] });
    await after.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
});

describe("examples/minimal: a translation of a page in a tree that already breaks the rules", () => {
  it("is removed below a page that has the home slug and below a parent chain deeper than maxDepth, as the answer says", async () => {
    const dataDir = tempDir("kestrel-minimal-translations-");
    const database = join(dataDir, "content.db");
    const call = async (kestrel: Kestrel, name: string, input: Record<string, unknown>) => {
      const result = await kestrel.run(name, { trigger: { kind: "http", name: "test" }, ...input });
      expect(result.status, `${name}: ${JSON.stringify(result.details)}`).toBe(200);
      return boundaryCast<{ id: string; token: string; translation?: { refusals: unknown[] } }>(result.result, "json");
    };
    const session = async (kestrel: Kestrel) => ({
      authorization: `Bearer ${(await call(kestrel, "login", { body: { username: "admin", password: "kestrel-demo" }, payload: { username: "admin", password: "kestrel-demo" } })).token}`,
    });
    const before = await bootExample(variants[0]!, dataDir, [], database, [], { home: "unused", maxDepth: 16 });
    const headers = await session(before);
    const create = async (slug: string, parent: string | null) => {
      const body = { slug, title: slug, status: "draft", locale: "de", parent };
      return (await call(before, "createPage", { headers, body, payload: body })).id;
    };
    const translated = async (slug: string, parent: string) => {
      const id = await create(slug, parent);
      const english = { locale: "en", slug: `${slug}-en`, title: slug, status: "draft" };
      await call(before, "updatePage", { headers, params: { id }, body: english, payload: english });
      return id;
    };
    const home = await create("home", null);
    const stuck = [await translated("below-home", home)];
    const top = await create("top", null);
    const middle = await create("middle", top);
    stuck.push(await translated("bottom", await create("low", middle)));
    await before.stop();

    const after = await bootExample(variants[0]!, dataDir, [], database);
    const again = await session(after);
    for (const id of stuck) {
      const answer = await call(after, "pageReferrers", {
        headers: again,
        params: { id },
        payload: { locale: "en" },
        query: { locale: "en" },
      });
      expect(answer.translation?.refusals).toEqual([]);
      await call(after, "deletePageTranslation", { headers: again, params: { id, locale: "en" } });
    }
    await after.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });
});

describe("examples/minimal: a translation answer that is not wired completely", () => {
  let dataDir = "";
  beforeEach(() => {
    dataDir = tempDir("kestrel-minimal-translations-");
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const withWorkflow = variants[2]!;
  const step = (name: string) => `${name}:pages?deletedBy=deletePageTranslation`;
  const content = step("content.translationRefusals");
  const workflow = step("workflow.translationRefusals");
  const site = step("site.translationRefusals");
  const asks = (...steps: string[]) =>
    definePipeline({
      name: "pageReferrers",
      steps: [
        "authn.requireUser",
        "authz.requireRole",
        "authz.require:pages.manage",
        "references.referrers:pages?deletedBy=deletePage",
        "site.refusals:pages?deletedBy=deletePage",
        ...steps,
      ],
    });
  const warnings = async (variant: Variant, ...steps: string[]) => {
    const kestrel = await bootExample(variant, dataDir, [asks(...steps)]);
    const found = kestrel.warnings.flatMap((warning) =>
      "check" in warning && String(warning.check).startsWith("translation-refusals") ? [warning.check] : [],
    );
    await kestrel.stop();
    return found;
  };

  it("adds nothing for a delete pipeline that runs neither the guard nor the path index", async () => {
    const elsewhere = [workflow, site].map((spec) => spec.replace("deletePageTranslation", "readPage"));
    const kestrel = await bootExample(withWorkflow, dataDir, [asks(content, ...elsewhere)]);
    const run = async (name: string, input: Record<string, unknown>) => {
      const result = await kestrel.run(name, { trigger: { kind: "http", name: "test" }, ...input });
      expect(result.status, result.error).toBe(200);
      return boundaryCast<{ id: string; token: string; translation?: { refusals: unknown[] } }>(result.result, "json");
    };
    const { token } = await run("login", {
      payload: { username: "admin", password: "kestrel-demo" },
      body: { username: "admin", password: "kestrel-demo" },
    });
    const headers = { authorization: `Bearer ${token}` };
    const write = (name: string, body: Record<string, unknown>, params: Record<string, string> = {}) =>
      run(name, { headers, params, body, payload: body });
    const page = async (slug: string, parent?: string) => {
      const { id } = await write("createPage", {
        slug,
        title: slug,
        status: "draft",
        locale: "de",
        ...(parent === undefined ? {} : { parent }),
      });
      await write("updatePage", { locale: "en", slug: `${slug}-en`, title: slug, status: "draft" }, { id });
      for (const locale of ["de", "en"])
        await run("transitionPagePublish", {
          headers,
          params: { id },
          body: {},
          payload: { locale },
          query: { locale },
        });
      return id;
    };
    const parent = await page("parent");
    await page("child", parent);
    const answer = await run("pageReferrers", {
      headers,
      params: { id: parent },
      payload: { locale: "en" },
      query: { locale: "en" },
    });
    expect(answer.translation?.refusals).toEqual([]);
    await kestrel.stop();
  });

  it("warns for a type with one slug when the site step is missing", async () => {
    expect(await warnings(variants[4]!, content)).toEqual(["translation-refusals-without-paths"]);
  });

  it("does not warn when every answering step is there", async () => {
    expect(await warnings(withWorkflow, content, workflow, site)).toEqual([]);
  });

  it("warns when the content step is missing", async () => {
    expect(await warnings(withWorkflow, workflow, site)).toEqual(["translation-refusals-without-content"]);
  });

  it("warns when the workflow step is missing", async () => {
    expect(await warnings(withWorkflow, content, site)).toEqual(["translation-refusals-without-workflow"]);
  });

  it("warns when the site step is missing", async () => {
    expect(await warnings(withWorkflow, content, workflow)).toEqual(["translation-refusals-without-paths"]);
  });

  it("asks for no workflow step where the workflow cannot refuse the removal", async () => {
    expect(await warnings(variants[3]!, content, site)).toEqual([]);
    expect(await warnings(variants[0]!, content, site)).toEqual([]);
  });

  it.each([
    "content.translationRefusals:pages",
    "site.translationRefusals:pages",
    "workflow.translationRefusals:pages",
  ])("fails the boot for %s, which names no delete pipeline", async (spec) => {
    await expect(bootExample(withWorkflow, dataDir, [asks(spec)])).rejects.toThrow(
      `${spec} needs ?deletedBy=<pipeline>`,
    );
  });
});
