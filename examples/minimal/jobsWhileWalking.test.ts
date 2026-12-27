import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import blobstore from "@michaelthielemann/kestrel-blobstore-filesystem";
import bulk, { deriveBulkPipelines, type BulkRoute } from "@michaelthielemann/kestrel-bulk-default";
import content from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import events from "@michaelthielemann/kestrel-events-inmemory";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import siteModule from "@michaelthielemann/kestrel-site-default";
import transfer, {
  deriveTransferPipelines,
  moduleOfSteps,
  type TransferRoute,
} from "@michaelthielemann/kestrel-transfer-default";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { withStandingWalk } from "./__fixtures__/standingContent.ts";

const PASSWORD = "a-long-enough-password";
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const FIELDS = {
  title: { type: "text", required: true },
  slug: { type: "slug", required: true },
  status: { type: "enum", options: ["draft", "published"] },
};
const TYPES = {
  pages: { kind: "multi", fields: FIELDS },
  posts: { kind: "multi", fields: FIELDS },
  settings: { kind: "single", fields: { mounts: { type: "json" } } },
};

const PUBLISHED = { status: "published" };

const SAVE = [
  definePipeline({
    name: "createPost",
    steps: [...SIGNED, { atomic: ["content.create:posts", "site.indexPath:posts"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "updatePost",
    steps: [...SIGNED, { atomic: ["content.update:posts", "site.indexPath:posts"] }, "site.announcePaths"],
  }),
  definePipeline({
    name: "deletePost",
    steps: [
      ...SIGNED,
      { atomic: ["content.trash:posts", "content.remove:posts", "site.indexPath:posts"] },
      "site.announcePaths",
    ],
  }),
  definePipeline({
    name: "restorePost",
    steps: [
      ...SIGNED,
      "content.loadTrash:posts?kind=document",
      "content.planImport:posts",
      "content.requireRestorable:posts?liveField=status&live=published",
      { atomic: ["content.createWithId:posts?origin=trash", "content.dropTrash:posts", "site.indexPath:posts"] },
      "site.announcePaths",
    ],
  }),
];
const BULK: BulkRoute[] = [
  { pipeline: "bulkUpdatePost", source: "updatePost", kind: "change", collection: "posts" },
  { pipeline: "bulkDeletePost", source: "deletePost", kind: "delete", collection: "posts" },
  { pipeline: "bulkRestorePost", source: "restorePost", kind: "restore", collection: "posts" },
];
const TRANSFER: TransferRoute[] = [
  { pipeline: "importCreatePost", save: "createPost", kind: "create", collection: "posts" },
  { pipeline: "importUpdatePost", save: "updatePost", kind: "update", collection: "posts" },
];
const CONTROL = [
  definePipeline({ name: "login", steps: ["authn.login"] }),
  definePipeline({ name: "listTrash", steps: [...SIGNED, "content.listTrash:posts"] }),
  definePipeline({ name: "readPaths", steps: ["content.list:posts", "site.attachPaths:posts"] }),
  definePipeline({
    name: "createPage",
    steps: [{ atomic: ["content.create:pages", "site.indexPath:pages"] }, "site.announcePaths"],
  }),
  ...["Update", "Delete", "Restore"].map((action) =>
    definePipeline({
      name: `start${action}`,
      steps: [...SIGNED, `bulk.start:bulk${action}Post?action=${action.toLowerCase()}`],
    }),
  ),
  definePipeline({ name: "bulkJob", steps: [...SIGNED, "bulk.job"] }),
  definePipeline({ name: "retryBulkJob", steps: [...SIGNED, "bulk.retry"] }),
  definePipeline({ name: "advanceBulkJobs", steps: ["bulk.advance"] }),
  ...["createUpload", "uploadPart", "stage", "check", "confirm", "retry", "job", "report"].map((step) =>
    definePipeline({ name: `transfer.${step}`, steps: [...SIGNED, `transfer.${step}`] }),
  ),
  definePipeline({ name: "advanceTransfers", steps: ["transfer.advance"] }),
];

let open = (): void => {};
const running: Kestrel[] = [];
afterEach(async () => {
  open();
  for (const kestrel of running.splice(0)) await kestrel.stop();
});

type Input = {
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  files?: Array<{ field: string; filename: string; contentType: string; data: Uint8Array }>;
};

interface Site {
  run: (pipeline: string, input?: Input) => ReturnType<Kestrel["run"]>;
  done: <T = Record<string, unknown>>(pipeline: string, input?: Input) => Promise<T>;
  tick: () => Promise<void>;
  isBuilding: () => boolean;
}

async function booted(dir: string, mount: boolean, site: ModuleDefinition = siteModule): Promise<Site> {
  const bulkPipelines = deriveBulkPipelines(SAVE, BULK);
  const transferPipelines = deriveTransferPipelines(SAVE, TRANSFER, {
    moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole"] }]),
  });
  const modules: Array<[string, ModuleDefinition, Record<string, unknown>]> = [
    ["store", persistence, { file: join(dir, "site.db") }],
    ["blobs", blobstore, { root: join(dir, "blobs") }],
    ["events", events, {}],
    ["direct", eventsDirect, {}],
    ["content", content, { types: TYPES, locales: ["de"], defaultLocale: "de", trashRetentionDays: 30 }],
    [
      "site",
      site,
      {
        routes: { pages: { liveWhen: PUBLISHED }, posts: { liveWhen: PUBLISHED, ...(mount ? { mount } : {}) } },
        ...(mount ? { mounts: { type: "settings", field: "mounts" } } : {}),
      },
    ],
    ["authz", authz, { roles: { admin: ["*"] } }],
    ["authn", authn, { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } }],
    ["bulk", bulk, { routes: BULK, maxAttempts: 2 }],
    ["transfer", transfer, { routes: TRANSFER, maxAttempts: 2, stuckAfterSeconds: 1 }],
  ];
  const kestrel = await boot({
    config: {
      modules: modules.map(([use, , config]) => ({ use, config })),
      triggers: [...bulkPipelines.triggers, ...transferPipelines.triggers],
      http: null,
    },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: [
      ...SAVE,
      ...bulkPipelines.pipelines,
      ...transferPipelines.pipelines,
      ...CONTROL,
      definePipeline({
        name: "setMounts",
        steps: mount
          ? [{ atomic: ["content.set:settings", "site.indexMounts"] }, "site.announcePaths"]
          : ["content.set:settings"],
      }),
    ],
    logger: silentLogger,
  });
  running.push(kestrel);
  await kestrel.start();
  const trigger = { kind: "http" as const, name: "test" };
  const session = await kestrel.run("login", { trigger, body: { username: "owner", password: PASSWORD } });
  const { token } = boundaryCast<{ token: string }>(session.result, "json");
  const run: Site["run"] = (pipeline, input = {}) =>
    kestrel.run(pipeline, {
      trigger,
      headers: { authorization: `Bearer ${token}` },
      ...input,
      payload: input.body ?? {},
    });
  return {
    run,
    async done<T>(pipeline: string, input?: Input): Promise<T> {
      const answer = await run(pipeline, input);
      expect(answer.status, `${pipeline}: ${answer.error ?? ""}`).toBe(200);
      return boundaryCast<T>(answer.result, "json");
    },
    async tick() {
      for (let round = 0; round < 10; round++) {
        for (const name of ["advanceBulkJobs", "advanceTransfers"])
          await kestrel.run(name, { trigger: { kind: "cron", name } });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    isBuilding: () => kestrel.health().modules.some((module) => module.ok && module.progress !== undefined),
  };
}

const post = (slug: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  slug,
  title: slug,
  status: "published",
  ...more,
});

async function pathsOf(site: Site): Promise<Record<string, string | null>> {
  const { items } = await site.done<{ items: Array<{ title: string; _paths: Record<string, string | null> }> }>(
    "readPaths",
  );
  return Object.fromEntries(items.map(({ title, _paths }) => [title, Object.values(_paths)[0] ?? null]));
}

interface JobView {
  id: string;
  state: string;
  total: number;
  done: number;
  retryable: number;
  failures: { items: Array<{ code: string; details?: { reason?: string } }> };
}

it("loses no entry of a bulk job, an import or a restore that writes while the paths are computed again", async () => {
  const dir = tempDir("kestrel-jobs-walking-");
  const before = await booted(dir, false);
  const stored = new Map<string, { id: string; updatedAt: number }>();
  for (const slug of ["one", "two", "gone", "back", "again", "imported"])
    stored.set(
      slug,
      await before.done("createPost", {
        body: post(slug, slug === "back" || slug === "again" ? { status: "draft" } : {}),
      }),
    );
  const blog = await before.done<{ id: string }>("createPage", { body: post("blog") });
  await before.done("setMounts", { body: { mounts: { posts: blog.id } } });
  const entry = (slug: string): { id: string; updatedAt: number } => {
    const { id = "", updatedAt = 0 } = stored.get(slug) ?? {};
    return { id, updatedAt };
  };
  for (const slug of ["back", "again"]) await before.done("deletePost", { params: { id: entry(slug).id } });
  const { items: trash } = await before.done<{ items: Array<{ id: string; documentId: string }> }>("listTrash");
  const trashed = (slug: string): string => trash.find(({ documentId }) => documentId === entry(slug).id)?.id ?? "";
  for (const kestrel of running.splice(0)) await kestrel.stop();

  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const site = await booted(dir, true, withStandingWalk(siteModule, { type: "posts", moment: "after", opened }));
  expect(site.isBuilding()).toBe(true);

  const start = async (pipeline: string, entries: unknown[], body?: Record<string, unknown>): Promise<string> =>
    (
      await site.done<JobView>(pipeline, {
        body: {
          requestKey: randomUUID(),
          selection: { kind: "entries", entries },
          ...(body === undefined ? {} : { body }),
        },
      })
    ).id;
  const jobs = [
    await start("startUpdate", [entry("one"), entry("two")], { status: "draft" }),
    await start("startDelete", [entry("gone")]),
    await start("startRestore", [{ id: trashed("back") }]),
  ];
  const file = new TextEncoder().encode(
    JSON.stringify({
      manifest: {
        format: "kestrel-transfer",
        formatVersion: 1,
        kestrelVersion: "6.1.0",
        createdAt: "2026-12-01T10:00:00.000Z",
        areas: {
          content: {
            posts: {
              kind: "multi",
              locales: ["de"],
              fields: { title: "text", slug: "slug", status: "enum" },
              count: 2,
            },
          },
          users: { count: 0 },
        },
      },
      content: {
        posts: [
          { id: entry("imported").id, locales: { de: post("imported-anew") } },
          { id: randomUUID(), locales: { de: post("imported-new") } },
        ],
      },
      media: [],
      users: [],
    }),
  );
  const { id: upload } = await site.done<{ id: string }>("transfer.createUpload", {
    body: { size: file.length, sha256: createHash("sha256").update(file).digest("hex") },
  });
  const params = { id: upload };
  await site.run("transfer.uploadPart", {
    params,
    body: { part: "0" },
    files: [{ field: "file", filename: "site.json", contentType: "application/json", data: file }],
  });
  await site.done("transfer.stage", { params });
  await site.done("transfer.check", { params, body: { mode: "migration" } });
  const phase = async (): Promise<string> => {
    await site.tick();
    return (await site.done<{ phase: string }>("transfer.job", { params })).phase;
  };
  await expect.poll(phase).toBe("checked");
  await site.done("transfer.confirm", { params, body: { conflictMode: "overwrite" } });
  const bulkStates = async (): Promise<JobView[]> => {
    await site.tick();
    return Promise.all(jobs.map((id) => site.done<JobView>("bulkJob", { params: { id } })));
  };

  await expect
    .poll(async () => (await bulkStates()).map(({ done, retryable, total }) => [done, retryable - total]))
    .toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
  expect(
    (await bulkStates()).flatMap(({ failures }) =>
      failures.items.map(({ code, details }) => `${code} ${details?.reason ?? ""}`),
    ),
  ).toEqual(Array.from({ length: 4 }, () => "TRANSIENT site-paths-building"));
  const imported = async (): Promise<string[]> => {
    await site.tick();
    const { items } = await site.done<{ items: Array<{ outcome: string | null; failure?: { reason?: string } }> }>(
      "transfer.report",
      { params },
    );
    return items.map(({ outcome, failure }) => [outcome, failure?.reason].filter(Boolean).join(" "));
  };
  await expect.poll(phase, { timeout: 10_000 }).toBe("finished");
  expect(await imported()).toEqual(["failed site-paths-building", "failed site-paths-building"]);
  expect(await site.run("restorePost", { params: { entry: trashed("again") } })).toMatchObject({
    status: 503,
    details: { reason: "site-paths-building" },
  });
  expect(await pathsOf(site)).toEqual({ one: "/one", two: "/two", gone: "/gone", imported: "/imported" });

  open();
  await expect.poll(() => site.isBuilding()).toBe(false);
  expect(await pathsOf(site)).toEqual({
    one: "/blog/one",
    two: "/blog/two",
    gone: "/blog/gone",
    imported: "/blog/imported",
  });
  for (const id of jobs) await site.done("retryBulkJob", { params: { id } });
  await site.done("transfer.retry", { params });
  await site.done("restorePost", { params: { entry: trashed("again") } });
  await expect
    .poll(async () => (await bulkStates()).map(({ state, done }) => `${state} ${done}`))
    .toEqual(["finished 2", "finished 1", "finished 1"]);
  await expect.poll(phase).toBe("finished");
  expect(await imported()).toEqual(["updated", "created"]);
  expect(await pathsOf(site)).toEqual({
    one: "/blog/one",
    two: "/blog/two",
    back: "/blog/back",
    again: "/blog/again",
    "imported-anew": "/blog/imported-anew",
    "imported-new": "/blog/imported-new",
  });
}, 30_000);
