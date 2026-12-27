import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, definePipeline, type Kestrel, type PipelineDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

interface Phase {
  home: string;
  maxDepth: number;
}

const signedIn = (permission: string) => ["authn.requireUser", "authz.requireRole", `authz.require:${permission}`];
const write = (name: string, permission: string, ...atomic: string[]) =>
  definePipeline({
    name,
    steps: [
      ...signedIn(permission),
      "validate.check:pages.body",
      "validate.sanitize:pages.body",
      { atomic },
      "site.announcePaths",
    ],
  });

const EXTRA: PipelineDefinition[] = [
  write("transitionPagePublish", "pages.publish", "workflow.apply:pages?transition=publish", "site.indexPath:pages"),
  write("trashPage", "pages.delete", "content.trash:pages", "content.remove:pages", "site.indexPath:pages"),
  write("importCreatePage", "pages.write", "content.createWithId:pages", "site.indexPath:pages"),
  write("importUpdatePage", "pages.write", "content.update:pages", "site.indexPath:pages"),
  definePipeline({ name: "listPageTrash", steps: [...signedIn("pages.write"), "content.listTrash:pages"] }),
  definePipeline({
    name: "restorePage",
    steps: [
      ...signedIn("pages.write"),
      "content.loadTrash:pages?kind=document",
      "validate.check:pages.body?origin=trash",
      "validate.sanitize:pages.body",
      "content.planImport:pages",
      "site.planImport:pages",
      "content.requireRestorable:pages",
      { atomic: ["content.createWithId:pages?origin=trash", "content.dropTrash:pages", "site.indexPath:pages"] },
      "site.announcePaths",
    ],
  }),
];

const TRIGGERS = [
  { http: "POST /admin/pages/:id/transitions/publish", pipeline: "transitionPagePublish" },
  { http: "POST /admin/pages/:id/trash", pipeline: "trashPage" },
  { http: "POST /admin/import/pages/:id", pipeline: "importCreatePage" },
  { http: "PATCH /admin/import/pages/:id", pipeline: "importUpdatePage" },
  { http: "GET /admin/trash/pages", pipeline: "listPageTrash" },
  { http: "POST /admin/trash/pages/:entry", pipeline: "restorePage" },
];

const GUARDED = /^content\.(create|createWithId|update|removeTranslation):pages/;

function fitted(pipeline: PipelineDefinition, home: string): PipelineDefinition {
  return definePipeline({
    name: pipeline.name,
    steps: pipeline.steps.map((entry) => {
      if (typeof entry === "string") return entry.replace("home=home", `home=${home}`);
      if (!("atomic" in entry)) return entry;
      const write = entry.atomic.find((spec) => GUARDED.test(spec));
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

async function bootExample(dataDir: string, { home, maxDepth }: Phase): Promise<Kestrel> {
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    triggers: [...loaded.triggers, ...TRIGGERS],
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Record<string, unknown>>(m.config, "host");
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
        return { ...m, config: { ...own, file: join(dataDir, "content.db") } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
        return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      if (m.use === "@michaelthielemann/kestrel-content-default")
        return { ...m, config: { ...own, trashRetentionDays: 30 } };
      if (m.use === "@michaelthielemann/kestrel-workflow-default")
        return { ...m, config: { collections: { news: "default", pages: "default" } } };
      if (m.use === "@michaelthielemann/kestrel-site-default") {
        const site = boundaryCast<{ routes: { pages: Record<string, unknown> } }>(own, "host");
        return { ...m, config: { ...own, maxDepth, routes: { pages: { ...site.routes.pages, home } } } };
      }
      return m;
    }),
  };
  const shipped = await loadPipelines(root, "pipelines");
  return boot({
    config,
    modules: await loadModules(root, config),
    pipelines: [...shipped, ...EXTRA].map((pipeline) => fitted(pipeline, home)),
    root,
  });
}

describe("examples/minimal: every way of saving a page in a tree that already breaks the rules", () => {
  let kestrel: Kestrel | undefined;
  let dataDir = "";
  let base = "";
  let token = "";
  const ids: Record<string, string> = {};
  const trashed: Record<string, string> = {};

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
  const refusal = async (method: string, path: string, json?: unknown): Promise<unknown> => {
    const answer = await request(method, path, json);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.json)}`).toBe(400);
    const [first] = boundaryCast<{ fields: Array<Record<string, unknown>> }>(answer.json.details, "json").fields;
    expect(typeof first?.message).toBe("string");
    return Object.fromEntries(Object.entries(first ?? {}).filter(([key]) => key !== "message" && key !== "parent"));
  };
  const tooDeep = (count: number) => ({ field: "parent", reason: "tooDeep", maxDepth: 3, count });
  const belowHome = { field: "parent", reason: "homeHasNoChildren" };

  const fields = (slug: string, parent: string | null = null) => ({
    locale: "de",
    slug,
    title: slug,
    status: "draft",
    parent,
  });
  const create = async (slug: string, parent?: string): Promise<string> => {
    const id = String((await saved("POST", "/pages", fields(slug, parent === undefined ? null : ids[parent]))).id);
    ids[slug] = id;
    return id;
  };
  const patch = (slug: string, change: Record<string, unknown>) =>
    saved("PATCH", `/pages/${ids[slug]}`, { locale: "de", ...change });
  const firstRevision = async (slug: string): Promise<string> => {
    const list = boundaryCast<{ items: Array<{ id: string; createdAt: number; parentId: string | null }> }>(
      await saved("GET", `/admin/pages/${ids[slug]}/revisions?locale=de`),
      "json",
    );
    return list.items.find((item) => item.parentId === null)!.id;
  };
  const start = async (phase: Phase) => {
    kestrel = await bootExample(dataDir, phase);
    const started = await kestrel.start();
    base = `http://127.0.0.1:${started.http?.port ?? 0}`;
    token = String((await saved("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
  };

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-tree-");
    await start({ home: "unused", maxDepth: 16 });
    await create("d1");
    await create("d2", "d1");
    await create("d3", "d2");
    await create("d4", "d3");
    await create("aside");
    await create("home");
    await create("below-home", "home");
    await create("kept", "d3");
    await patch("kept", { title: "Kept again" });
    await create("moved", "d3");
    await patch("moved", { parent: null });
    for (const [slug, parent] of [
      ["gone-shallow", "d2"],
      ["gone-deep", "d3"],
      ["gone-below-home", "home"],
    ] as const) {
      await create(slug, parent);
      await saved("POST", `/admin/pages/${ids[slug]}/trash`);
    }
    const trash = boundaryCast<{ items: Array<{ id: string; documentId: string }> }>(
      await saved("GET", "/admin/trash/pages"),
      "json",
    );
    for (const entry of trash.items) trashed[entry.documentId] = entry.id;
    await kestrel!.stop();
    await start({ home: "home", maxDepth: 3 });
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates and duplicates only where the new page is allowed", async () => {
    await create("new-at-limit", "d2");
    expect(await refusal("POST", "/pages", fields("copy-of-d4", ids.d3))).toEqual(tooDeep(0));
    expect(await refusal("POST", "/pages", fields("copy-of-below-home", ids.home))).toEqual(belowHome);
  });

  it("updates pages that are too deep or below the home page, and changes their status by a transition one after the other", async () => {
    const stuck = ["d4", "kept", "below-home", "home"];
    for (const slug of stuck) await patch(slug, { title: `${slug} changed` });
    for (const slug of stuck) await saved("POST", `/admin/pages/${ids[slug]}/transitions/publish?locale=de`, {});
  });

  it("refuses an update that takes a subtree further down", async () => {
    await create("under-aside", "aside");
    expect(await refusal("PATCH", `/pages/${ids.d2}`, { locale: "de", parent: ids["under-aside"] })).toEqual(
      tooDeep(4),
    );
  });

  it("restores a revision that leaves the page where it is, not one that takes it further down", async () => {
    await saved("POST", `/admin/pages/${ids.kept}/revisions/${await firstRevision("kept")}/restore?locale=de`, {
      locale: "de",
    });
    expect(
      await refusal("POST", `/admin/pages/${ids.moved}/revisions/${await firstRevision("moved")}/restore?locale=de`, {
        locale: "de",
      }),
    ).toEqual(tooDeep(0));
  });

  it("restores a page from the trash only where a new page would be allowed", async () => {
    const restore = (slug: string) => `/admin/trash/pages/${trashed[ids[slug]!]}`;
    await saved("POST", restore("gone-shallow"));
    expect(await refusal("POST", restore("gone-deep"))).toEqual(tooDeep(0));
    expect(await refusal("POST", restore("gone-below-home"))).toEqual(belowHome);
  });

  it("imports new and changed pages by the same rules", async () => {
    await saved("POST", "/admin/import/pages/11111111-1111-4111-8111-111111111111", fields("imported", ids.d2));
    expect(
      await refusal(
        "POST",
        "/admin/import/pages/22222222-2222-4222-8222-222222222222",
        fields("imported-deep", ids.d3),
      ),
    ).toEqual(tooDeep(0));
    await saved("PATCH", `/admin/import/pages/${ids.d4}`, { locale: "de", title: "Imported" });
    expect(
      await refusal("PATCH", `/admin/import/pages/${ids.aside}`, { locale: "de", slug: "aside", parent: ids.home }),
    ).toEqual(belowHome);
  });

  it("is repaired page by page, in any order", async () => {
    await patch("d4", { parent: ids.d1 });
    await patch("d3", { parent: null });
    await patch("home", { slug: "start" });
    await patch("below-home", { parent: ids.d1 });
    expect(await refusal("PATCH", `/pages/${ids.d1}`, { locale: "de", slug: "home" })).toEqual({
      field: "slug",
      reason: "homeHasSubpages",
      count: 3,
    });
  });
});
