import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import blobstore from "@michaelthielemann/kestrel-blobstore-filesystem";
import content from "@michaelthielemann/kestrel-content-default";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import events from "@michaelthielemann/kestrel-events-inmemory";
import media from "@michaelthielemann/kestrel-media-default";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import revisions from "@michaelthielemann/kestrel-revisions-default";
import site from "@michaelthielemann/kestrel-site-default";
import transfer, { deriveTransferPipelines, type ExportRoute } from "@michaelthielemann/kestrel-transfer-default";
import workflow from "@michaelthielemann/kestrel-workflow-default";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PASSWORD = "a-long-enough-password";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const text = (more: Record<string, unknown> = {}) => ({ type: "text", localized: true, ...more });
const status = { type: "enum", options: ["draft", "published"] };
const TYPES = {
  posts: { kind: "multi", fields: { title: text({ required: true }), remark: text(), sku: { type: "text" } } },
  notes: { kind: "multi", fields: { title: text() } },
  pages: {
    kind: "multi",
    fields: {
      name: text(),
      title: text({ required: true }),
      proof: text({ required: true }),
      slug: { type: "slug", localized: true },
      parent: { type: "ref", to: "pages" },
      status,
    },
  },
  drafts: { kind: "multi", fields: { title: text(), status } },
};
const ENTRY = ["id", "createdAt", "updatedAt", "_translations"];
const GRANTS = {
  posts: [...ENTRY, "title", "_workingCopy"],
  notes: [...ENTRY, "title"],
  pages: [...ENTRY, "name", "status"],
  drafts: [...ENTRY, "title"],
  media: ["id", "filename"],
  users: ["id", "username"],
};

const gate = (permission: string) => [...SIGNED, `authz.require:${permission}`];
const kept = (type: string) => [...gate(`${type}.write`), `authz.keepFields:${type}`];
const cut = (type: string, shape = "item") => `authz.fields:${type}?shape=${shape}`;
const pipeline = (name: string, steps: PipelineDefinition["steps"]) => definePipeline({ name, steps });
const owner = (name: string, ...steps: PipelineDefinition["steps"][number][]) =>
  pipeline(name, [...gate("everything.manage"), ...steps]);

const LISTS = ["posts", "notes"].map((type) =>
  pipeline(`list.${type}`, [...gate(`${type}.write`), `content.list:${type}`, cut(type, "list")]),
);
const EXPORTS: ExportRoute[] = [
  { pipeline: "exportPosts", read: "list.posts", area: "content", collection: "posts" },
  { pipeline: "exportNotes", read: "list.notes", area: "content", collection: "notes" },
];
const PIPELINES = [
  pipeline("login", ["authn.login"]),
  owner("createUser", "authn.createUser"),
  owner("createPost", { atomic: ["content.create:posts", "revisions.record:posts"] }),
  owner("createNote", "content.create:notes"),
  owner(
    "createPage",
    { atomic: ["workflow.guard:pages", "content.create:pages", "site.indexPath:pages"] },
    "site.announcePaths",
  ),
  owner(
    "updatePage",
    { atomic: ["workflow.guard:pages", "content.update:pages", "site.indexPath:pages"] },
    "site.announcePaths",
  ),
  owner("createDraft", { atomic: ["workflow.guard:drafts", "content.create:drafts", "revisions.record:drafts"] }),
  owner("publishDraft", "authz.require:drafts.publish", { atomic: ["workflow.apply:drafts?transition=publish"] }),
  owner("saveCopy", "revisions.saveCopy:posts"),
  owner("trashPost", { atomic: ["content.trash:posts", "content.remove:posts"] }),
  owner("upload", "media.upload"),
  owner("describeItem", "media.update"),
  pipeline("getPost", [...gate("posts.write"), "content.get:posts", cut("posts")]),
  pipeline("listCopies", [...gate("posts.write"), "revisions.listCopies:posts", cut("posts", "list")]),
  pipeline("updateItem", [...kept("media"), "media.update", cut("media")]),
  pipeline("listItems", [...gate("media.write"), "media.list", cut("media", "list")]),
  pipeline("uploadItem", [...kept("media"), "media.upload", cut("media")]),
  pipeline("replaceItem", [...kept("media"), "media.replace", cut("media")]),
  pipeline("changeUser", [...kept("users"), "authn.updateUser", cut("users")]),
  pipeline("addUser", [...kept("users"), "authn.createUser", cut("users")]),
  pipeline("takeUser", [...kept("users"), "authn.importUser"]),
  pipeline("planUser", [...kept("users"), "authn.planImport"]),
  pipeline("takeItem", [...kept("media"), "media.uploadWithId", cut("media")]),
  pipeline("planItem", [...kept("media"), "media.planImport"]),
  owner("listUsers", "authn.listUsers"),
  pipeline("getDraft", [...gate("drafts.write"), "content.get:drafts", cut("drafts")]),
  pipeline("getPage", [...gate("pages.write"), "content.get:pages", cut("pages")]),
  pipeline("listVersions", [...kept("posts"), "revisions.list:posts"]),
  pipeline("listDraftVersions", [...kept("drafts"), "revisions.list:drafts"]),
  pipeline("nameDraftVersion", [...kept("drafts"), "revisions.label:drafts"]),
  pipeline("readVersion", [...kept("posts"), "revisions.read:posts"]),
  pipeline("readCopy", [...kept("posts"), "revisions.readCopy:posts"]),
  pipeline("listTrash", [...kept("posts"), "content.listTrash:posts"]),
  pipeline("readTree", [...kept("pages"), "site.readTree:pages"]),
  pipeline("previewPath", [...kept("pages"), "site.previewPath:pages"]),
  ...["pages", "drafts"].flatMap((type) => [
    pipeline(`status.${type}`, [...kept(type), `workflow.status:${type}`]),
    pipeline(`history.${type}`, [...kept(type), `workflow.history:${type}`]),
    pipeline(`plan.${type}`, [
      ...gate(`${type}.publish`),
      `authz.keepFields:${type}`,
      `workflow.schedule:${type}?transition=publish`,
    ]),
  ]),
  pipeline("emitDue", ["workflow.emitDue"]),
  pipeline("runDue", [{ atomic: ["workflow.applyScheduled:pages"] }]),
  pipeline("startExport", [...SIGNED, "transfer.startExport"]),
  pipeline("exportJob", [...SIGNED, "transfer.job"]),
  pipeline("advance", ["transfer.advance"]),
];

type Row = Record<string, unknown>;
type Input = {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Row;
  files?: Array<{ field: string; filename: string; contentType: string; data: Uint8Array }>;
};
type Who = "owner" | "editor";
const HIDDEN = { remark: "Hidden remark", sku: "Hidden sku" };
const LEFT_OUT = { code: "withheld-fields", message: "Fields this account may not see are left out." };

const dir = tempDir("kestrel-kept-reads-");
let kestrel: Kestrel;
const tokens: Record<Who, string> = { owner: "", editor: "" };

const run = (who: Who, name: string, input: Input = {}) =>
  kestrel.run(name, {
    trigger: { kind: "http", name: "test" },
    headers: { authorization: `Bearer ${tokens[who]}` },
    ...input,
    payload: { ...input.query, ...input.body },
  });

async function done(who: Who, name: string, input: Input = {}): Promise<Row> {
  const answer = await run(who, name, input);
  expect(answer.status, `${name}: ${answer.error ?? ""}`).toBe(200);
  if (who === "editor")
    expect(JSON.stringify(answer.result), name).not.toMatch(/Hidden|hidden-|"(?:remark|sku|proof|bytes)"|\/proof/);
  return boundaryCast<Row>(answer.result, "json");
}

const post = async () =>
  String((await done("owner", "createPost", { body: { locale: "de", title: "Titel", ...HIDDEN } })).id);
const cron = (name: string) => kestrel.run(name, { trigger: { kind: "cron", name } });

beforeAll(async () => {
  const derived = deriveTransferPipelines(LISTS, [], {}, EXPORTS);
  const modules: Array<[string, ModuleDefinition, Row]> = [
    ["store", persistence, { file: join(dir, "site.db") }],
    ["blobs", blobstore, { root: join(dir, "blobs") }],
    ["events", events, {}],
    ["direct", eventsDirect, {}],
    ["content", content, { types: TYPES, locales: ["de", "en"], defaultLocale: "de", trashRetentionDays: 30 }],
    ["media", media, { replaceOriginals: true }],
    [
      "site",
      site,
      { routes: { pages: { parentField: "parent", labelField: "title", liveWhen: { status: "published" } } } },
    ],
    ["revisions", revisions, { workingCopies: ["posts"] }],
    ["workflow", workflow, { collections: { pages: "default", drafts: "default" } }],
    [
      "authz",
      authz,
      {
        roles: {
          admin: ["*"],
          editor: [
            "posts.write",
            "notes.write",
            "pages.write",
            "pages.publish",
            "drafts.write",
            "drafts.publish",
            "media.write",
            "media.list",
            "users.write",
          ],
        },
        fields: { editor: GRANTS },
      },
    ],
    ["authn", authn, { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } }],
    ["transfer", transfer, { exports: EXPORTS }],
  ];
  kestrel = await boot({
    config: {
      modules: modules.map(([use, , config]) => ({ use, config })),
      triggers: [...derived.triggers, { event: "workflow.due", pipeline: "runDue" }],
      http: null,
    },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: [...LISTS, ...derived.pipelines, ...PIPELINES],
    logger: silentLogger,
  });
  await kestrel.start();
  const login = async (username: string) =>
    String(
      boundaryCast<Row>(
        (
          await kestrel.run("login", {
            trigger: { kind: "http", name: "test" },
            body: { username, password: PASSWORD },
          })
        ).result,
        "json",
      ).token,
    );
  tokens.owner = await login("owner");
  await done("owner", "createUser", { body: { username: "edda", password: PASSWORD, roles: ["editor"] } });
  tokens.editor = await login("edda");
});

afterAll(async () => {
  await kestrel?.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("a read by an account that sees an entry in part", () => {
  it("shows an entry, a list, the entries with a working copy and a changed media item without the rest", async () => {
    const id = await post();
    const { updatedAt } = await done("owner", "getPost", { params: { id } });
    await done("owner", "saveCopy", {
      params: { id },
      query: { expectedUpdatedAt: String(updatedAt), locale: "de" },
      body: { title: "Kopie", ...HIDDEN },
    });
    expect(await done("editor", "getPost", { params: { id } })).toMatchObject({ title: "Titel" });
    expect(await done("editor", "list.posts")).toMatchObject({ total: 1, items: [{ title: "Titel" }] });
    expect(await done("editor", "listCopies")).toMatchObject({
      total: 1,
      items: [{ title: "Titel", _workingCopy: true }],
    });
    const item = await done("owner", "upload", {
      files: [{ field: "file", filename: "a.png", contentType: "image/png", data: PNG }],
    });
    const params = { id: String(item.id) };
    await done("owner", "describeItem", { params, body: { locale: "de", alt: "Hidden alt" } });
    expect(await done("editor", "updateItem", { params, body: { locale: "de", filename: "a2.png" } })).toEqual({
      id: item.id,
      filename: "a2.png",
    });
  });

  it("changes no text of a media item it does not see, and finds none by its type or folder", async () => {
    const item = await done("owner", "upload", {
      body: { folder: "hidden-folder" },
      files: [{ field: "file", filename: "d.png", contentType: "image/png", data: PNG }],
    });
    const params = { id: String(item.id) };
    await done("owner", "describeItem", { params, body: { locale: "de", alt: "Hidden alt" } });
    const sent = {
      alt: "Neu",
      title: null,
      description: "",
      folder: "",
      provenance: { origin: "human" },
      textOrigin: {},
    };
    for (const [field, value] of Object.entries(sent)) {
      const refused = await run("editor", "updateItem", {
        params,
        body: { locale: "de", filename: "e.png", [field]: value },
      });
      expect(refused, field).toMatchObject({ status: 400, details: { reason: "kept-field", fields: [{ field }] } });
    }
    await done("owner", "upload", {
      body: { folder: "hidden-folder" },
      files: [{ field: "file", filename: "f.png", contentType: "image/png", data: Buffer.concat([PNG, PNG]) }],
    });
    const taken = await run("editor", "updateItem", { params, body: { filename: "f.png" } });
    expect(taken).toMatchObject({
      status: 409,
      details: { reason: "name-taken", filename: "f.png" },
      error: "media/default: another item in the folder of this one is already named f.png",
    });
    expect(JSON.stringify(taken)).not.toContain("hidden-folder");
    expect(
      await done("owner", "listItems", { query: { folder: "hidden-folder", q: "d.png", type: "image", locale: "de" } }),
    ).toMatchObject({ total: 1, items: [{ filename: "d.png", alt: "Hidden alt" }] });
    expect(await run("editor", "listItems", { query: { type: "image" } })).toMatchObject({
      status: 400,
      details: { reason: "unreadable-field", field: "contentType" },
    });
    expect(await run("editor", "listItems", { query: { folder: "hidden-folder" } })).toMatchObject({
      status: 400,
      details: { reason: "unreadable-field", field: "folder" },
    });
    expect(await done("editor", "listItems", { query: { q: "d.png" } })).toMatchObject({
      total: 1,
      items: [{ filename: "d.png" }],
    });
  });

  it("changes neither the roles of an account nor the provenance of a replaced file, which it does not see", async () => {
    const { id } = await done("owner", "createUser", {
      body: { username: "ada", password: PASSWORD, roles: ["editor"] },
    });
    const params = { id: String(id) };
    expect(await run("editor", "changeUser", { params, body: { username: "ida", roles: ["admin"] } })).toMatchObject({
      status: 400,
      details: { reason: "kept-field", fields: [{ field: "roles" }] },
    });
    expect(await done("editor", "changeUser", { params, body: { username: "ida" } })).toEqual({ id, username: "ida" });
    const file = { field: "file", filename: "g.png", contentType: "image/png", data: PNG };
    const item = await done("owner", "upload", { files: [file] });
    expect(
      await run("editor", "replaceItem", {
        params: { id: String(item.id) },
        body: { provenance: '{"origin":"human"}' },
        files: [file],
      }),
    ).toMatchObject({ status: 400, details: { reason: "kept-field", fields: [{ field: "provenance" }] } });
  });

  it("creates and imports no account with a role it does not see", async () => {
    const sent = { username: "uwe", password: PASSWORD };
    const params = { id: "0e0e0e0e-0000-4000-8000-00000000000e" };
    const refused = { status: 400, details: { reason: "kept-field", fields: [{ field: "roles" }] } };
    expect(await run("editor", "addUser", { body: { ...sent, roles: ["admin"] } })).toMatchObject(refused);
    for (const name of ["takeUser", "planUser"]) {
      expect(await run("editor", name, { params, body: { username: "uwe", roles: ["admin"] } }), name).toMatchObject(
        refused,
      );
      expect(await run("editor", name, { params, body: { username: "uwe", active: true } }), name).toMatchObject({
        status: 400,
        details: { fields: [{ field: "active" }] },
      });
    }
    const named = async () =>
      boundaryCast<Row[]>(await done("owner", "listUsers"), "json").filter(({ username }) => username === "uwe");
    expect(await named()).toEqual([]);
    const { id } = await done("editor", "addUser", { body: sent });
    expect(await named()).toMatchObject([{ id, roles: [] }]);
  });

  it("uploads into no folder and with no provenance it does not see", async () => {
    const files = [
      { field: "file", filename: "h.png", contentType: "image/png", data: Buffer.concat([PNG, PNG, PNG]) },
    ];
    const params = { id: "0e0e0e0e-0000-4000-8000-00000000000f" };
    for (const [field, value] of Object.entries({ folder: "hidden-folder", provenance: "human" })) {
      for (const name of ["uploadItem", "takeItem", "planItem"])
        expect(
          await run("editor", name, { params, body: { [field]: value }, files }),
          `${name} ${field}`,
        ).toMatchObject({ status: 400, details: { reason: "kept-field", fields: [{ field }] } });
    }
    expect(await done("owner", "listItems", { query: { q: "h.png" } })).toMatchObject({ total: 0 });
    expect(await done("editor", "takeItem", { params, body: { filename: "i.png" }, files })).toEqual({
      id: params.id,
      filename: "i.png",
    });
  });

  it("learns from no size what a field it does not see holds", async () => {
    const listed = async (remark: string) => {
      const { id } = await done("owner", "createPost", { body: { locale: "de", title: "Titel", remark } });
      const params = { id: String(id) };
      expect(boundaryCast<Row[]>((await done("owner", "listVersions", { params })).items, "json")[0]).toHaveProperty(
        "bytes",
      );
      return boundaryCast<Row[]>((await done("editor", "listVersions", { params })).items, "json").map((version) =>
        Object.entries(version).filter(([name]) => !["id", "documentId", "createdAt"].includes(name)),
      );
    };
    expect(await listed("Hidden")).toEqual(await listed("Hidden and longer"));
  });

  it("answers an upload without the rest, also when the file was there already", async () => {
    const file = (filename: string, data: Uint8Array) => ({ field: "file", filename, contentType: "image/png", data });
    const b = file("b.png", PNG);
    const c = file("c.png", Buffer.concat([PNG]));
    const { id } = await done("owner", "upload", { files: [b] });
    await done("owner", "describeItem", { params: { id: String(id) }, body: { locale: "de", alt: "Hidden alt" } });
    expect(await done("editor", "uploadItem", { files: [b] })).toEqual({ id, filename: "b.png" });
    expect(await done("editor", "uploadItem", { files: [c] })).toEqual({
      id: expect.any(String) as string,
      filename: "c.png",
    });
    expect(await done("editor", "uploadItem", { files: [b, c] })).toEqual({
      items: [
        { id, filename: "b.png" },
        { id: expect.any(String) as string, filename: "c.png" },
      ],
      errors: [],
      ids: [],
    });
    expect(await done("editor", "replaceItem", { params: { id: String(id) }, files: [b] })).toEqual({
      id,
      filename: "b.png",
    });
    expect(await done("owner", "upload", { files: [b] })).toMatchObject({ id, provenance: { origin: "unknown" } });
  });

  it("shows no state an entry had, in the list of its versions and where one gets a name, when it does not see the state", async () => {
    const { id } = await done("owner", "createDraft", { body: { locale: "de", title: "Titel" } });
    const params = { id: String(id) };
    const { items, notice } = await done("editor", "listDraftVersions", { params });
    expect(items).toMatchObject([{ status: null, live: false }]);
    expect(notice).toEqual(LEFT_OUT);
    const revisionId = String(boundaryCast<Row[]>(items, "json")[0]?.id);
    expect(
      await done("editor", "nameDraftVersion", { params: { ...params, revisionId }, body: { label: "Erste" } }),
    ).toMatchObject({ label: "Erste", status: null });
    expect(await done("owner", "listDraftVersions", { params })).toMatchObject({
      items: [{ label: "Erste", status: "draft" }],
    });
  });

  it("shows an older version without the rest and says that something is left out", async () => {
    const id = await post();
    const { items } = await done("editor", "listVersions", { params: { id } });
    const [version] = boundaryCast<Array<{ id: string }>>(items, "json");
    const params = { id, revisionId: version?.id ?? "" };
    const shown = await done("editor", "readVersion", { params });
    expect(shown).toMatchObject({
      snapshot: { title: "Titel" },
      notice: LEFT_OUT,
      restore: { dropped: [], missing: [], notice: { code: "kept-fields" } },
    });
    const whole = await done("owner", "readVersion", { params });
    expect(whole).toMatchObject({ snapshot: { title: "Titel", ...HIDDEN } });
    expect(whole).not.toHaveProperty("notice");
  });

  it("shows a working copy and what it began from without the rest", async () => {
    const id = await post();
    const { updatedAt } = await done("owner", "getPost", { params: { id } });
    await done("owner", "saveCopy", {
      params: { id },
      query: { expectedUpdatedAt: String(updatedAt), locale: "de" },
      body: { title: "Kopie", ...HIDDEN },
    });
    expect(await done("editor", "readCopy", { params: { id }, query: { base: "true" } })).toMatchObject({
      snapshot: { title: "Kopie" },
      base: { title: "Titel" },
      notice: LEFT_OUT,
    });
    expect(await done("owner", "readCopy", { params: { id }, query: { base: "true" } })).toMatchObject({
      snapshot: HIDDEN,
      base: HIDDEN,
    });
  });

  it("shows the trash without the rest", async () => {
    const id = await post();
    await done("owner", "trashPost", { params: { id } });
    const { items, notice } = await done("editor", "listTrash");
    expect(boundaryCast<Row[]>(items, "json").find(({ documentId }) => documentId === id)).toMatchObject({
      fields: { title: "Titel" },
    });
    expect(notice).toEqual(LEFT_OUT);
  });

  it("learns from the workflow state that a required field it does not see is empty, and not which", async () => {
    const { id } = await done("owner", "createPage", {
      body: { locale: "de", name: "Seite", title: "Titel", proof: "" },
    });
    const params = { id: String(id) };
    const unnamed = {
      code: "incomplete",
      details: {
        reason: "kept-required",
        message: expect.stringContaining("required field") as string,
        gaps: [],
        total: 0,
      },
    };
    expect(await done("editor", "status.pages", { params })).toMatchObject({
      state: "draft",
      options: [{ transition: "publish", blocked: unnamed }],
    });
    await done("editor", "plan.pages", { params, body: { at: Date.now() + 20 } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await cron("emitDue");
    expect(await done("editor", "status.pages", { params })).toMatchObject({
      schedules: [{ state: "missed", blocked: unnamed }],
    });
    expect(JSON.stringify(await done("owner", "status.pages", { params }))).toContain("/proof");
  });

  it("learns no workflow state from a field it does not see, and plans no change of it", async () => {
    const { id } = await done("owner", "createDraft", { body: { locale: "de", title: "Titel" } });
    const params = { id: String(id) };
    const early = await run("editor", "plan.drafts", { params, body: { at: Date.now() + 60_000 } });
    expect(early).toMatchObject({ status: 400, details: { reason: "kept-field" } });
    await done("owner", "publishDraft", { params });
    expect(await done("editor", "status.drafts", { params })).toMatchObject({
      state: null,
      options: [],
      schedules: [],
      notice: LEFT_OUT,
    });
    expect(await done("editor", "history.drafts", { params })).toEqual({ items: [], total: 0, notice: LEFT_OUT });
    expect(await done("owner", "history.drafts", { params })).toMatchObject({
      total: 1,
      items: [{ from: "draft", to: "published" }],
    });
  });

  it("finds a page in the tree and in the preview of an address by its id where the label is hidden", async () => {
    const { id } = await done("owner", "createPage", {
      body: { locale: "de", name: "Seite", title: "Hidden title", proof: "x", slug: "hidden-slug" },
    });
    const tree = boundaryCast<Row[]>(await done("editor", "readTree"), "json");
    expect(tree.find((page) => page.id === id)).toEqual({
      id,
      parent: null,
      label: id,
      paths: { de: null, en: null },
      live: { de: false, en: false },
      missingAbove: null,
    });
    const preview = await run("editor", "previewPath", { body: { locale: "de", slug: "hidden-slug" } });
    expect(preview.result).toMatchObject({
      path: "",
      reachable: false,
      reason: "the address is taken",
      conflict: { path: "", id, label: id },
      notice: LEFT_OUT,
    });
    const { id: below } = await done("owner", "createPage", {
      body: { locale: "de", name: "Unterseite", title: "Hidden title", proof: "x", slug: "one", parent: id },
    });
    expect(await done("editor", "previewPath", { body: { id: below, locale: "de", slug: "two" } })).toMatchObject({
      path: "",
      reason: null,
      exposesParentSlug: null,
    });
    expect(await done("owner", "previewPath", { body: { id: below, locale: "de", slug: "two" } })).toMatchObject({
      path: "/hidden-slug/two",
    });
    expect(boundaryCast<Row[]>(await done("owner", "readTree"), "json").find((page) => page.id === id)).toMatchObject({
      label: "Hidden title",
      paths: { de: "/hidden-slug" },
    });
  });

  it("exports a collection it sees whole, and gets no file of one it sees in part", async () => {
    await post();
    await done("owner", "createNote", { body: { locale: "de", title: "Notiz" } });
    const exported = async (who: Who, collections: string[]) => {
      const { id } = boundaryCast<Row>(
        (await run(who, "startExport", { body: { content: collections } })).result,
        "json",
      );
      const job = async () => {
        await cron("advance");
        return boundaryCast<Row>((await run(who, "exportJob", { params: { id: String(id) } })).result, "json");
      };
      await expect.poll(async () => (await job()).phase).toMatch(/finished|failed/);
      return job();
    };
    expect(await exported("editor", ["notes"])).toMatchObject({ phase: "finished", counts: { content: { notes: 1 } } });
    const refused = await exported("editor", ["notes", "posts"]);
    expect(refused).toMatchObject({
      phase: "failed",
      parts: 0,
      failure: { reason: "withheld-fields", member: "content/posts.jsonl" },
    });
    expect(JSON.stringify(refused.failure)).not.toMatch(/remark|sku/);
    expect(await exported("owner", ["posts"])).toMatchObject({ phase: "finished" });
  });
});
