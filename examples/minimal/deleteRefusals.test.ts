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

const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABmX/9k=",
  "base64",
);

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

interface Refusal {
  reason: string;
  step: string;
  type: string;
  id?: string;
  collection?: string;
}

interface Single {
  referrers: Array<{ type: string; id: string; fields: string[] }>;
  refusals?: Refusal[];
}

interface Many {
  referrers: Record<string, Single["referrers"]>;
  refusals?: Record<string, Refusal[]>;
}

interface Variant {
  name: string;
  guarded: boolean;
  trash: boolean;
}

const variants: Variant[] = [
  { name: "with the reference guard", guarded: true, trash: false },
  { name: "with the reference guard overridden away", guarded: false, trash: false },
  { name: "with a delete that keeps the page in the trash", guarded: true, trash: true },
];

function changedDelete(shipped: PipelineDefinition, variant: Variant): PipelineDefinition {
  if (variant.guarded && !variant.trash) return shipped;
  return definePipeline({
    name: shipped.name,
    steps: shipped.steps.map((entry) => {
      if (typeof entry === "string" || !("atomic" in entry)) return entry;
      const kept = entry.atomic.filter((spec) => variant.guarded || spec !== "references.guard:pages");
      return {
        atomic: kept.flatMap((spec) =>
          variant.trash && spec === "content.remove:pages" ? ["content.trash:pages", spec] : [spec],
        ),
      };
    }),
  });
}

async function bootExample(variant: Variant, dataDir: string, extra: PipelineDefinition[] = []): Promise<Kestrel> {
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Record<string, unknown>>(m.config, "host");
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
        return { ...m, config: { ...own, file: ":memory:" } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
        return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      if (m.use === "@michaelthielemann/kestrel-content-default") {
        const content = boundaryCast<{ types: Record<string, { fields: Record<string, unknown> }> }>(own, "host");
        return {
          ...m,
          config: {
            ...own,
            ...(variant.trash ? { trashRetentionDays: 30 } : {}),
            types: {
              ...content.types,
              pages: {
                ...content.types.pages,
                fields: { ...content.types.pages!.fields, related: { type: "ref", to: "pages" } },
              },
              blog: {
                kind: "multi",
                fields: {
                  slug: { type: "slug", required: true, localized: true },
                  title: { type: "text", required: true, localized: true },
                  status: { type: "enum", options: ["draft", "published"], required: true, localized: true },
                },
              },
              settings: {
                ...content.types.settings,
                fields: { ...content.types.settings!.fields, menu: { type: "json" }, mounts: { type: "json" } },
              },
            },
          },
        };
      }
      if (m.use === "@michaelthielemann/kestrel-site-default") {
        const routes = boundaryCast<Record<string, unknown>>(own.routes, "host");
        return {
          ...m,
          config: {
            ...own,
            routes: { ...routes, blog: { liveWhen: { status: "published" }, mount: true } },
            mounts: { type: "settings", field: "mounts" },
          },
        };
      }
      if (m.use === "@michaelthielemann/kestrel-references-default") {
        return {
          ...m,
          config: {
            ...own,
            schemas: {
              "settings.menu": { type: "array", items: { type: "string", "x-kestrel-ref": "pages" } },
              "settings.mounts": {
                type: "object",
                properties: { blog: { type: ["string", "null"], "x-kestrel-ref": "pages" } },
              },
            },
          },
        };
      }
      return m;
    }),
  };
  const settings = definePipeline({
    name: "setSettings",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:settings.write",
      { atomic: ["content.set:settings", "references.index:settings", "site.indexMounts"] },
      "site.announcePaths",
    ],
  });
  const replaced = new Map([settings, ...extra].map((pipeline) => [pipeline.name, pipeline]));
  const shipped = (await loadPipelines(root, "pipelines")).map((pipeline) =>
    pipeline.name === "deletePage" ? changedDelete(pipeline, variant) : pipeline,
  );
  const pipelines = [...shipped.filter((pipeline) => !replaced.has(pipeline.name)), ...replaced.values()];
  return boot({ config, modules: await loadModules(root, config), pipelines, root, validateOutput: true });
}

describe.each(variants)("examples/minimal: what the referrer answer refuses, $name", (variant) => {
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
  const page = async (extra: Record<string, unknown> = {}): Promise<string> => {
    slugs += 1;
    return String(
      (
        await saved("POST", "/pages", {
          slug: `page-${slugs}`,
          title: `Page ${slugs}`,
          status: "draft",
          locale: "de",
          ...extra,
        })
      ).id,
    );
  };
  const assign = async (menu: string[], blog: string | null): Promise<string> =>
    String((await saved("PUT", "/settings", { title: "Site", locale: "de", menu, mounts: { blog } })).id);

  const upload = async (trailing = 0): Promise<string> => {
    const form = new FormData();
    form.append(
      "file",
      new Blob([new Uint8Array([...JPEG, ...new Array<number>(trailing).fill(0)])], { type: "image/jpeg" }),
      `upload-${trailing}.jpg`,
    );
    const response = await fetch(`${base}/media`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    expect(response.status).toBe(200);
    return String(boundaryCast<{ id: string }>(await response.json(), "json").id);
  };

  const verdict = async (
    id: string,
    kind: "pages" | "media" = "pages",
  ): Promise<{ single: Single; refusals: Refusal[]; deletion: Answer }> => {
    const single = boundaryCast<Single>(await saved("GET", `/admin/references/to/${kind}/${id}`), "json");
    const many = boundaryCast<Many>(await saved("GET", `/admin/references/to/${kind}?ids=${id}`), "json");
    expect(many.referrers[id]).toEqual(single.referrers);
    expect(many.refusals?.[id]).toEqual(single.refusals);
    expect(single.refusals).toBeDefined();
    const refusals = single.refusals ?? [];
    const deletion = await request("DELETE", `/${kind}/${id}`);
    expect(
      refusals.length === 0,
      `refusals ${JSON.stringify(refusals)}, DELETE ${deletion.status}: ${JSON.stringify(deletion.json)}`,
    ).toBe(deletion.status === 200);
    if (deletion.status !== 200) expect(deletion.status).toBe(409);
    return { single, refusals, deletion };
  };
  const reasons = (refusals: Refusal[]): string[] => refusals.map((refusal) => refusal.reason).sort();

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-refusals-");
    kestrel = await bootExample(variant, dataDir);
    const started = await kestrel.start();
    base = `http://127.0.0.1:${started.http?.port ?? 0}`;
    token = String((await saved("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
    await assign([], null);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  if (variant.guarded && !variant.trash) {
    it("runs no refusing step in the shipped delete pipelines that the answer does not cover", () => {
      const refusing = (name: string) =>
        kestrel
          ?.describe()
          .pipelines.find((pipeline) => pipeline.name === name)
          ?.steps.filter((step) => !SESSION_STEPS.has(step.spec) && step.description.errors?.[409] !== undefined)
          .map((step) => step.spec);
      expect(refusing("deletePage")).toEqual(["references.guard:pages", "site.indexPath:pages"]);
      expect(refusing("deleteMedia")).toEqual(["references.guard:media"]);
    });
  }

  it("names a page that only the menu links", async () => {
    const target = await page();
    const settings = await assign([target], null);
    const { refusals } = await verdict(target);
    expect(refusals).toEqual(
      variant.guarded
        ? [
            {
              reason: "reference",
              step: "references.guard:pages",
              type: "settings",
              id: settings,
              consent: "breakReferences",
            },
          ]
        : [],
    );
    await assign([], null);
  });

  it("names a child saved in two locales once", async () => {
    const parent = await page();
    await saved("PATCH", `/pages/${parent}`, {
      locale: "en",
      slug: `parent-${slugs}`,
      title: "Parent",
      status: "draft",
    });
    const child = await page({ parent });
    await saved("PATCH", `/pages/${child}`, { locale: "en", slug: `child-${slugs}`, title: "Child", status: "draft" });
    const { refusals } = await verdict(parent);
    expect(refusals.filter((refusal) => refusal.reason === "child")).toEqual([
      { reason: "child", step: "site.indexPath:pages", type: "pages", id: child, consent: "breakAddresses" },
    ]);
  });

  it("answers for both pages of a cycle of references", async () => {
    const first = await page();
    const second = await page({ related: first });
    await saved("PATCH", `/pages/${first}`, { locale: "de", related: second });
    expect(reasons((await verdict(first)).refusals)).toEqual(variant.guarded ? ["reference"] : []);
    expect(reasons((await verdict(second)).refusals)).toEqual(variant.guarded ? ["reference"] : []);
  });

  it("names the page that holds a file, and nothing for an unused file", async () => {
    const used = await upload();
    const holder = await page({ hero: used });
    expect((await verdict(used, "media")).refusals).toEqual([
      { reason: "reference", step: "references.guard:media", type: "pages", id: holder, consent: "breakReferences" },
    ]);
    expect((await verdict(await upload(1), "media")).refusals).toEqual([]);
  });

  it("refuses nothing for an id that no entry has", async () => {
    expect(await saved("GET", "/admin/references/to/pages/unknown")).toEqual({
      referrers: [],
      total: 0,
      hidden: 0,
      refusals: [],
      losingAddress: 0,
    });
  });

  it("refuses nothing for a page nothing holds on to", async () => {
    const { refusals } = await verdict(await page());
    expect(refusals).toEqual([]);
  });

  it("names a referrer only while the delete runs the guard", async () => {
    const target = await page();
    const referrer = await page({ related: target });
    const { refusals } = await verdict(target);
    expect(refusals).toEqual(
      variant.guarded
        ? [
            {
              reason: "reference",
              step: "references.guard:pages",
              type: "pages",
              id: referrer,
              consent: "breakReferences",
            },
          ]
        : [],
    );
  });

  it("names a child page", async () => {
    const parent = await page();
    const child = await page({ parent });
    const { refusals } = await verdict(parent);
    expect(reasons(refusals)).toEqual(variant.guarded ? ["child", "reference"] : ["child"]);
    expect(refusals.find((refusal) => refusal.reason === "child")).toEqual({
      reason: "child",
      step: "site.indexPath:pages",
      type: "pages",
      id: child,
      consent: "breakAddresses",
    });
  });

  it("names a mounted collection", async () => {
    const target = await page();
    await assign([], target);
    const { refusals } = await verdict(target);
    expect(reasons(refusals)).toEqual(variant.guarded ? ["mount", "reference"] : ["mount"]);
    expect(refusals.find((refusal) => refusal.reason === "mount")).toEqual({
      reason: "mount",
      step: "site.indexPath:pages",
      type: "settings",
      collection: "blog",
      consent: "breakAddresses",
    });
    await assign([], null);
  });

  it("keeps every field of a mount page that the menu links too", async () => {
    const target = await page();
    const settings = await assign([target], target);
    const { single, refusals } = await verdict(target);
    expect(single.referrers).toEqual([
      { type: "settings", id: settings, via: "body", fields: ["menu", "mounts"], locales: [] },
    ]);
    expect(reasons(refusals)).toEqual(variant.guarded ? ["mount", "reference"] : ["mount"]);
    await assign([], null);
  });

  it("does not count a page referring to itself", async () => {
    const target = await page();
    await saved("PATCH", `/pages/${target}`, { locale: "de", related: target });
    const { refusals } = await verdict(target);
    expect(refusals).toEqual([]);
  });
});

describe("examples/minimal: a referrer pipeline that is not wired to the delete", () => {
  let dataDir = "";
  beforeEach(() => {
    dataDir = tempDir("kestrel-minimal-refusals-");
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const referrers = "references.referrers:pages?deletedBy=deletePage";
  const boots = (...steps: string[]) =>
    bootExample(variants[0]!, dataDir, [
      definePipeline({
        name: "pageReferrers",
        steps: ["authn.requireUser", "authz.requireRole", "authz.require:pages.manage", ...steps],
      }),
    ]);

  it.each(["references.referrers:pages?deletedBy=gone", "site.refusals:pages?deletedBy=gone"])(
    "fails the boot for %s",
    async (step) => {
      await expect(boots("references.referrers:pages", step)).rejects.toThrow(
        'names the delete pipeline "gone", which does not exist',
      );
    },
  );

  it.each(["site.refusals:pages", "site.refusals:pages?deletedby=deletePage"])(
    "fails the boot for %s, which names no delete pipeline",
    async (step) => {
      await expect(boots(referrers, step)).rejects.toThrow("site.refusals:pages needs ?deletedBy=<pipeline>");
    },
  );

  it.each([
    ["without site.refusals", []],
    ["with site.refusals naming another pipeline", ["site.refusals:pages?deletedBy=deletePageTranslation"]],
  ])("warns at boot %s", async (_name, after) => {
    const kestrel = await boots(referrers, ...after);
    expect(
      kestrel.warnings
        .filter((warning) => "module" in warning && warning.module === "site/default")
        .map(({ message, hint }) => `${message} hint: ${hint}`),
    ).toEqual([
      `pipeline "pageReferrers" runs ${referrers} without site.refusals:pages?deletedBy=deletePage after it; its refusals leave out the child pages and mounted collections that keep deletePage from removing a document hint: add site.refusals:pages?deletedBy=deletePage after ${referrers}`,
    ]);
    await kestrel.stop();
  });

  it("does not warn for the shipped pipelines", async () => {
    const kestrel = await bootExample(variants[0]!, dataDir);
    expect(kestrel.warnings.filter((warning) => "module" in warning && warning.module === "site/default")).toEqual([]);
    await kestrel.stop();
  });
});
