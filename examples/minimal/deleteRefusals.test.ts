import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, definePipeline, type Kestrel, type PipelineDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";

const root = dirname(fileURLToPath(import.meta.url));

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

function deletePipeline(variant: Variant) {
  return definePipeline({
    name: "deletePage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.delete",
      {
        atomic: [
          ...(variant.guarded ? ["references.guard:pages"] : []),
          ...(variant.trash ? ["content.trash:pages"] : []),
          "content.remove:pages",
          "revisions.remove:pages",
          "references.unindex:pages",
          "links.unextract:pages",
          "site.indexPath:pages",
        ],
      },
      "site.announcePaths",
      "events.emit:page.deleted",
      "events.relay",
    ],
  });
}

async function bootExample(variant: Variant, dataDir: string, extra: PipelineDefinition[] = []): Promise<Kestrel> {
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Record<string, unknown>>(m.config, "host");
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite") return { ...m, config: { ...own, file: ":memory:" } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite") return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem") return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      if (m.use === "@michaelthielemann/kestrel-content-default") {
        const content = boundaryCast<{ types: Record<string, { fields: Record<string, unknown> }> }>(own, "host");
        return {
          ...m,
          config: {
            ...own,
            ...(variant.trash ? { trashRetentionDays: 30 } : {}),
            types: {
              ...content.types,
              pages: { ...content.types.pages, fields: { ...content.types.pages!.fields, related: { type: "ref", to: "pages" } } },
              blog: { kind: "multi", fields: { slug: { type: "slug", required: true, localized: true }, title: { type: "text", required: true, localized: true }, status: { type: "enum", options: ["draft", "published"], required: true, localized: true } } },
              settings: { ...content.types.settings, fields: { ...content.types.settings!.fields, menu: { type: "json" }, mounts: { type: "json" } } },
            },
          },
        };
      }
      if (m.use === "@michaelthielemann/kestrel-site-default") {
        const routes = boundaryCast<Record<string, unknown>>(own.routes, "host");
        return { ...m, config: { ...own, routes: { ...routes, blog: { liveWhen: { status: "published" }, mount: true } }, mounts: { type: "settings", field: "mounts" } } };
      }
      if (m.use === "@michaelthielemann/kestrel-references-default") {
        return {
          ...m,
          config: {
            ...own,
            schemas: {
              "settings.menu": { type: "array", items: { type: "string", "x-kestrel-ref": "pages" } },
              "settings.mounts": { type: "object", properties: { blog: { type: ["string", "null"], "x-kestrel-ref": "pages" } } },
            },
          },
        };
      }
      return m;
    }),
  };
  const replaced = new Map(
    [
      deletePipeline(variant),
      definePipeline({
        name: "setSettings",
        steps: ["authn.requireUser", "authz.requireRole", "authz.require:settings.write", { atomic: ["content.set:settings", "references.index:settings", "site.indexMounts"] }, "site.announcePaths"],
      }),
    ].map((pipeline) => [pipeline.name, pipeline]),
  );
  const pipelines = (await loadPipelines(root, "pipelines")).map((pipeline) => replaced.get(pipeline.name) ?? pipeline);
  return boot({ config, modules: await loadModules(root, config), pipelines: [...pipelines, ...extra], root, validateOutput: true });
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
    const response = await fetch(`${base}${path}`, { method, headers, ...(json === undefined ? {} : { body: JSON.stringify(json) }) });
    return { status: response.status, json: boundaryCast<Record<string, unknown>>(await response.json(), "json") };
  };
  const saved = async (method: string, path: string, json?: unknown): Promise<Record<string, unknown>> => {
    const answer = await request(method, path, json);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.json)}`).toBe(200);
    return answer.json;
  };
  const page = async (extra: Record<string, unknown> = {}): Promise<string> => {
    slugs += 1;
    return String((await saved("POST", "/pages", { slug: `page-${slugs}`, title: `Page ${slugs}`, status: "draft", locale: "de", ...extra })).id);
  };
  const assign = async (menu: string[], blog: string | null): Promise<string> => String((await saved("PUT", "/settings", { title: "Site", locale: "de", menu, mounts: { blog } })).id);

  const verdict = async (id: string): Promise<{ single: Single; refusals: Refusal[]; deletion: Answer }> => {
    const single = boundaryCast<Single>(await saved("GET", `/admin/references/to/pages/${id}`), "json");
    const many = boundaryCast<Many>(await saved("GET", `/admin/references/to/pages?ids=${id}`), "json");
    expect(many.referrers[id]).toEqual(single.referrers);
    expect(many.refusals?.[id]).toEqual(single.refusals);
    expect(single.refusals).toBeDefined();
    const refusals = single.refusals ?? [];
    const deletion = await request("DELETE", `/pages/${id}`);
    expect(refusals.length === 0, `refusals ${JSON.stringify(refusals)}, DELETE ${deletion.status}: ${JSON.stringify(deletion.json)}`).toBe(deletion.status === 200);
    if (deletion.status !== 200) expect(deletion.status).toBe(409);
    return { single, refusals, deletion };
  };
  const reasons = (refusals: Refusal[]): string[] => refusals.map((refusal) => refusal.reason).sort();

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "kestrel-minimal-refusals-"));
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

  it("refuses nothing for a page nothing holds on to", async () => {
    const { refusals } = await verdict(await page());
    expect(refusals).toEqual([]);
  });

  it("names a referrer only while the delete runs the guard", async () => {
    const target = await page();
    const referrer = await page({ related: target });
    const { refusals } = await verdict(target);
    expect(refusals).toEqual(variant.guarded ? [{ reason: "reference", step: "references.guard:pages", type: "pages", id: referrer }] : []);
  });

  it("names a child page", async () => {
    const parent = await page();
    const child = await page({ parent });
    const { refusals } = await verdict(parent);
    expect(reasons(refusals)).toEqual(variant.guarded ? ["child", "reference"] : ["child"]);
    expect(refusals.find((refusal) => refusal.reason === "child")).toEqual({ reason: "child", step: "site.indexPath:pages", type: "pages", id: child });
  });

  it("names a mounted collection", async () => {
    const target = await page();
    await assign([], target);
    const { refusals } = await verdict(target);
    expect(reasons(refusals)).toEqual(variant.guarded ? ["mount", "reference"] : ["mount"]);
    expect(refusals.find((refusal) => refusal.reason === "mount")).toEqual({ reason: "mount", step: "site.indexPath:pages", type: "settings", collection: "blog" });
    await assign([], null);
  });

  it("keeps every field of a mount page that the menu links too", async () => {
    const target = await page();
    const settings = await assign([target], target);
    const { single, refusals } = await verdict(target);
    expect(single.referrers).toEqual([{ type: "settings", id: settings, via: "body", fields: ["menu", "mounts"], locales: [] }]);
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

describe("examples/minimal: a deletedBy that names no pipeline", () => {
  it.each(["references.referrers:pages?deletedBy=gone", "site.refusals:pages?deletedBy=gone"])("fails the boot for %s", async (step) => {
    const dataDir = mkdtempSync(join(tmpdir(), "kestrel-minimal-refusals-"));
    const asks = definePipeline({ name: "asks", steps: ["references.referrers:pages", step] });
    await expect(bootExample(variants[0]!, dataDir, [asks])).rejects.toThrow('names the delete pipeline "gone", which does not exist');
    rmSync(dataDir, { recursive: true, force: true });
  });
});
