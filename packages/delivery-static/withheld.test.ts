import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { renderFailed } from "@michaelthielemann/kestrel-contracts/helpers/renderer";
import { err } from "@michaelthielemann/kestrel-contracts/errors";
import type { Renderer, RenderOutcome, RenderWithheld } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, STATE, STATUS, type Delivery, type StatusRow } from "./impl.ts";
import { configSchema } from "./module.ts";
import { WITHHELD_CHANGE } from "./constants.ts";
import { touches } from "./helpers.ts";

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: { type: "text" },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};

const MOVED: RenderWithheld = { kind: "withheld", reason: "redirected", target: "/elsewhere" };
const GONE: RenderWithheld = { kind: "withheld", reason: "gone" };
const MOVED_RECORD = { reason: "redirected", target: "/elsewhere" };

function fakeContent() {
  const rows = new Map<string, Record<string, unknown>>();
  const doc = (row: Record<string, unknown>): ContentDocument => ({
    id: String(row.id),
    createdAt: 1,
    updatedAt: 1,
    ...row,
  });
  const content: Content = {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    async get(_type, id) {
      const row = id === undefined ? undefined : rows.get(id);
      return ok(row ? doc(row) : null);
    },
    async list(_type, filter = {}, options = {}) {
      const all = [...rows.values()].map(doc).filter((d) => matchesFilter(d, filter));
      return ok({
        items: all.slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? all.length)),
        total: all.length,
      });
    },
    create: () => Promise.reject(new Error("n/a")),
    set: () => Promise.reject(new Error("n/a")),
    update: () => Promise.reject(new Error("n/a")),
    remove: () => Promise.reject(new Error("n/a")),
    removeTranslation: () => Promise.reject(new Error("n/a")),
  };
  const put = (id: string, slug: string, status = "published") => rows.set(id, { id, slug, title: id, status });
  return { content, put };
}

const site: Site = {
  resolve: () => Promise.reject(new Error("n/a")),
  pathOf: (_type, document) => (typeof document.slug === "string" && document.slug !== "" ? `/${document.slug}` : null),
  resolveLinks: async (_type, document) => ok(document),
};

function fakeBlobs(): Blobstore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    async put(key, data) {
      files.set(key, new TextDecoder().decode(data));
      return ok();
    },
    async get(key) {
      const found = files.get(key);
      return ok(found === undefined ? null : new TextEncoder().encode(found));
    },
    async remove(key) {
      files.delete(key);
      return ok();
    },
    async move() {
      throw new Error("n/a");
    },
    async list(prefix) {
      return ok(
        [...files].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, size: value.length })),
      );
    },
  };
}

interface Answers {
  at: Map<string, RenderWithheld>;
  perFormat: Map<string, RenderWithheld>;
  failing: Set<string>;
  version: number;
  during: (() => Promise<void>) | undefined;
  after: (() => Promise<void>) | undefined;
}

function fakeRenderer(answers: Answers): Renderer {
  return {
    formats: () => ["html", "pdf"],
    async render(input) {
      await answers.during?.();
      if (answers.failing.has(input.path)) return err(renderFailed("boom"));
      const withheld = answers.perFormat.get(input.format) ?? answers.at.get(input.path);
      const answer: RenderOutcome = withheld ?? {
        kind: "rendered",
        data: `<main>${input.path} v${answers.version}</main>`,
        contentType: "text/html",
        extension: input.format,
      };
      await answers.after?.();
      return ok(answer);
    },
  };
}

interface Options {
  redirectedFiles?: "keep" | "remove";
  formats?: string[];
  db?: ReturnType<typeof createFakePersistence>;
}

async function harness(options: Options = {}) {
  const { content, put } = fakeContent();
  const blobs = fakeBlobs();
  const db = options.db ?? createFakePersistence();
  const infos: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const logger: Logger = { step() {}, info: (message, data) => void infos.push({ message, data }), error() {} };
  const answers: Answers = {
    at: new Map(),
    perFormat: new Map(),
    failing: new Set(),
    version: 1,
    during: undefined,
    after: undefined,
  };
  const events = { emit: async () => {}, on: () => () => {} };
  const clock = { at: 1_000_000 };
  const config = configSchema.parse({
    types: { pages: {} },
    prefix: "site/",
    siteUrl: "https://site.example",
    llms: { full: true },
    formats: options.formats ?? ["html"],
    dependencies: { render: "events" },
    ...(options.redirectedFiles === undefined ? {} : { redirectedFiles: options.redirectedFiles }),
  });
  const delivery: Delivery = await createDeliveryStatic(
    config,
    { content, site, renderer: fakeRenderer(answers), blobs, db, logger, events },
    () => clock.at,
  );
  const publish = async (id: string) => expectOk(await delivery.publish("pages", id))[0];
  const pageFiles = () =>
    [...blobs.files.keys()].filter((key) => key.endsWith("index.html") || key.endsWith("index.pdf")).sort();
  const row = async (id: string) => expectOk(await db.findOne<StatusRow>(STATUS, { docId: id }));
  const marked = async () =>
    expectOk(await db.findMany<StatusRow>(STATUS, { staleToken: { ne: null } }, { sort: { id: "asc" } })).items.map(
      (item) => item.docId,
    );
  const drain = async () => {
    for (const docId of await marked()) expectOk(await delivery.republishOutput({ type: "pages", docId, locale: "" }));
  };
  return { delivery, infos, put, blobs, db, answers, clock, publish, pageFiles, row, marked, drain };
}

const withheldPage = { id: "p1", slug: "old" };

async function publishedThenWithheld(options: Options = {}, answer: RenderWithheld = MOVED) {
  const h = await harness(options);
  h.put(withheldPage.id, withheldPage.slug);
  await h.publish("p1");
  h.answers.at.set("/old", answer);
  const status = await h.publish("p1");
  return { ...h, status };
}

describe("delivery/static: a withheld address", () => {
  it("keeps the files of the last render of a redirected address by default", async () => {
    const h = await publishedThenWithheld();
    expect(h.status).toMatchObject({
      state: "withheld",
      path: "/old",
      error: null,
      stale: false,
      staleFailed: false,
      dependencies: null,
      withheld: { reason: "redirected", target: "/elsewhere", filesKept: true },
    });
    expect(h.pageFiles()).toEqual(["site/old/index.html"]);
    expect(await h.row("p1")).toMatchObject({
      state: "withheld",
      path: "/old",
      writtenKeys: { html: "site/old/index.html" },
      withheld: { reason: "redirected", target: "/elsewhere" },
      depSet: null,
    });
  });

  it("removes them with redirectedFiles: remove", async () => {
    const h = await publishedThenWithheld({ redirectedFiles: "remove" });
    expect(h.status).toMatchObject({
      state: "withheld",
      path: "/old",
      error: null,
      withheld: { reason: "redirected", target: "/elsewhere", filesKept: false },
    });
    expect(h.pageFiles()).toEqual([]);
    expect(await h.row("p1")).toMatchObject({ writtenKeys: {}, pendingRemoval: null });
  });

  it("removes the files of a gone address also while redirected files are kept", async () => {
    const h = await publishedThenWithheld({ redirectedFiles: "keep" }, GONE);
    expect(h.status).toMatchObject({ state: "withheld", withheld: { reason: "gone", filesKept: false } });
    expect(h.pageFiles()).toEqual([]);
  });

  it("removes the kept files once the switch says remove and the page renders again", async () => {
    const kept = await publishedThenWithheld();
    const h = await harness({ db: kept.db, redirectedFiles: "remove" });
    for (const [key, value] of kept.blobs.files) h.blobs.files.set(key, value);
    h.put("p1", "old");
    h.answers.at.set("/old", MOVED);
    await h.publish("p1");
    expect(h.pageFiles()).toEqual([]);
  });

  it.each(["keep", "remove"] as const)(
    "leaves a page with no file behind when it was never rendered (%s)",
    async (redirectedFiles) => {
      const h = await harness({ redirectedFiles });
      h.put("p1", "old");
      h.answers.at.set("/old", MOVED);
      expect(await h.publish("p1")).toMatchObject({
        state: "withheld",
        path: "/old",
        publishedAt: null,
        withheld: { filesKept: false },
      });
      h.blobs.files.set("site/old/index.html", "somebody else's file");
      expectOk(await h.delivery.unpublish("pages", "p1"));
      expect(h.pageFiles()).toEqual(["site/old/index.html"]);
    },
  );

  it.each(["keep", "remove"] as const)(
    "removes the files of the old path when the withheld address is a new one (%s)",
    async (redirectedFiles) => {
      const h = await harness({ redirectedFiles });
      h.put("p1", "old");
      await h.publish("p1");
      h.put("p1", "new");
      h.answers.at.set("/new", MOVED);
      expect(await h.publish("p1")).toMatchObject({ state: "withheld", path: "/new", withheld: { filesKept: false } });
      expect(h.pageFiles()).toEqual([]);
    },
  );

  it.each(["keep", "remove"] as const)("is not failed, not stale and not retried (%s)", async (redirectedFiles) => {
    const h = await harness({ redirectedFiles });
    h.put("p1", "old");
    h.answers.failing.add("/old");
    await h.publish("p1");
    expect(await h.marked()).toEqual(["p1"]);
    h.answers.failing.clear();
    h.answers.at.set("/old", MOVED);
    await h.drain();
    expect(await h.marked()).toEqual([]);
    expect(expectOk(await h.delivery.readStaleStatus())).toMatchObject({ stale: 0, failed: 0, unknown: 0 });
    expect(expectOk(await h.delivery.retryStale())).toEqual({ retried: 0 });
    expect(await h.row("p1")).toMatchObject({ state: "withheld", error: null, staleAttempts: 0 });
  });

  it.each(["keep", "remove"] as const)(
    "is in none of the index files, also when it is the only page (%s)",
    async (redirectedFiles) => {
      const h = await harness({ redirectedFiles });
      h.put("p1", "old");
      h.put("p2", "other");
      await h.publish("p1");
      await h.publish("p2");
      expectOk(await h.delivery.exportIndexes());
      expectOk(await h.delivery.exportLlmsFull());
      expect(h.blobs.files.get("site/sitemap.xml")).toContain("https://site.example/old");
      h.answers.at.set("/old", MOVED);
      await h.publish("p1");
      expectOk(await h.delivery.exportIndexes());
      expectOk(await h.delivery.exportLlmsFull());
      for (const name of ["sitemap.xml", "llms.txt", "llms-full.txt"])
        expect(h.blobs.files.get(`site/${name}`), name).not.toContain("https://site.example/old");
      h.answers.at.set("/other", GONE);
      await h.publish("p2");
      expect(expectOk(await h.delivery.exportIndexes())).toEqual({ entries: 0 });
      expectOk(await h.delivery.exportLlmsFull());
      expect(h.blobs.files.has("site/sitemap.xml")).toBe(false);
      expect(h.blobs.files.get("site/llms.txt")).not.toContain("https://site.example/");
    },
  );

  it("is counted by reason, with the switch position in the stale status and the first outputs of each reason in the status of its type", async () => {
    const h = await harness();
    for (let i = 0; i < 25; i++) {
      h.put(`p${String(i).padStart(2, "0")}`, `s${i}`);
      h.answers.at.set(`/s${i}`, i === 0 ? GONE : MOVED);
      await h.publish(`p${String(i).padStart(2, "0")}`);
    }
    expect(expectOk(await h.delivery.readStaleStatus()).withheld).toEqual({
      redirected: 24,
      gone: 1,
      redirectedFiles: "keep",
    });
    const status = expectOk(await h.delivery.readTypeStatus("pages"));
    expect(status.withheld).toMatchObject({ redirected: 24, gone: 1 });
    expect(status.withheld.outputs).toHaveLength(21);
    expect(status.withheld.outputs[0]).toEqual({
      type: "pages",
      docId: "p00",
      locale: "",
      path: "/s0",
      reason: "gone",
      filesKept: false,
    });
    expect(status.withheld.outputs[1]).toEqual({
      type: "pages",
      docId: "p01",
      locale: "",
      path: "/s1",
      reason: "redirected",
      target: "/elsewhere",
      filesKept: false,
    });
    const removing = await harness({ redirectedFiles: "remove" });
    expect(expectOk(await removing.delivery.readStaleStatus()).withheld).toEqual({
      redirected: 0,
      gone: 0,
      redirectedFiles: "remove",
    });
    expect(expectOk(await removing.delivery.readTypeStatus("pages")).withheld).toEqual({
      redirected: 0,
      gone: 0,
      outputs: [],
    });
  });

  it("lists up to 20 outputs of each reason in id order, however many of the other reason come first", async () => {
    const h = await harness();
    const ids = Array.from({ length: 47 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    for (const [i, id] of ids.entries()) {
      h.put(id, id);
      h.answers.at.set(`/${id}`, i < 25 ? MOVED : GONE);
      await h.publish(id);
    }
    const { withheld } = expectOk(await h.delivery.readTypeStatus("pages"));
    expect(withheld).toMatchObject({ redirected: 25, gone: 22 });
    expect(withheld.outputs.map((output) => [output.docId, output.reason])).toEqual([
      ...ids.slice(0, 20).map((id) => [id, "redirected"]),
      ...ids.slice(25, 45).map((id) => [id, "gone"]),
    ]);
  });

  it("counts withheld documents in publishAll", async () => {
    const h = await harness();
    h.put("p1", "old");
    h.put("p2", "other");
    h.answers.at.set("/old", MOVED);
    expect(expectOk(await h.delivery.publishAll("pages"))).toEqual({ documents: 2, live: 1, errors: 0, withheld: 1 });
  });

  it("is a failure when one format is rendered and another withheld", async () => {
    const h = await harness({ formats: ["html", "pdf"] });
    h.put("p1", "old");
    await h.publish("p1");
    h.answers.perFormat.set("pdf", MOVED);
    expect(await h.publish("p1")).toMatchObject({
      state: "error",
      error: "the formats disagree on whether /old is withheld",
      withheld: null,
    });
    expect(h.pageFiles()).toEqual(["site/old/index.html", "site/old/index.pdf"]);
  });

  it("is withheld when every format says so", async () => {
    const h = await harness({ formats: ["html", "pdf"], redirectedFiles: "remove" });
    h.put("p1", "old");
    await h.publish("p1");
    h.answers.at.set("/old", MOVED);
    expect(await h.publish("p1")).toMatchObject({ state: "withheld" });
    expect(h.pageFiles()).toEqual([]);
  });

  it("loses against an unpublish that happens during the render", async () => {
    const h = await harness();
    h.put("p1", "old");
    await h.publish("p1");
    h.answers.at.set("/old", MOVED);
    h.answers.during = async () => {
      h.answers.during = undefined;
      expectOk(await h.delivery.unpublish("pages", "p1"));
    };
    expect(await h.publish("p1")).toBeUndefined();
    expect(h.pageFiles()).toEqual([]);
    expect(await h.row("p1")).toMatchObject({ state: "deleted" });
  });

  it("keeps the kept files when a later render fails, and when it renders again overwrites them", async () => {
    const h = await publishedThenWithheld();
    h.answers.at.clear();
    h.answers.failing.add("/old");
    expect(await h.publish("p1")).toMatchObject({ state: "error", path: "/old", withheld: null });
    expect(h.pageFiles()).toEqual(["site/old/index.html"]);
    h.answers.failing.clear();
    h.answers.version = 2;
    expect(await h.publish("p1")).toMatchObject({ state: "live", withheld: null });
    expect(h.blobs.files.get("site/old/index.html")).toContain("v2");
    expect(await h.row("p1")).toMatchObject({ withheld: null });
  });

  it("removes the kept files when the page is unpublished, switched to draft or moved", async () => {
    const unpublished = await publishedThenWithheld();
    expectOk(await unpublished.delivery.unpublish("pages", "p1"));
    expect(unpublished.pageFiles()).toEqual([]);

    const drafted = await publishedThenWithheld();
    drafted.put("p1", "old", "draft");
    expect(await drafted.publish("p1")).toMatchObject({ state: "draft", withheld: null });
    expect(drafted.pageFiles()).toEqual([]);

    const moved = await publishedThenWithheld();
    moved.put("p1", "new");
    expect(await moved.publish("p1")).toMatchObject({ state: "live", path: "/new" });
    expect(moved.pageFiles()).toEqual(["site/new/index.html"]);
  });

  it("removes the kept files when the type is no longer delivered", async () => {
    const h = await publishedThenWithheld();
    await h.db.updateMany<StatusRow>(STATUS, { docId: "p1" }, { locale: "fr" });
    h.put("p1", "old", "draft");
    h.clock.at += 10 * 60_000;
    expectOk(await h.delivery.resumeStale());
    h.clock.at += 10 * 60_000;
    expectOk(await h.delivery.resumeStale());
    expect(h.pageFiles()).toEqual([]);
  });

  it("is no orphan finding while its files are kept", async () => {
    const h = await publishedThenWithheld();
    expectOk(await h.delivery.checkBuild("b1"));
    await h.drain();
    expect(h.pageFiles()).toContain("site/old/index.html");
    h.clock.at += 10 * 60_000;
    expectOk(await h.delivery.resumeStale());
    expect(expectOk(await h.delivery.readStaleStatus()).orphans).toMatchObject({ count: 0 });
  });

  it("loses the files it kept to a page that is published at its path, which takes them along when it leaves", async () => {
    const h = await publishedThenWithheld();
    expectOk(await h.delivery.checkBuild("b1"));
    h.answers.at.clear();
    h.answers.version += 1;
    h.put("p2", "old");
    await h.publish("p2");
    h.put("p2", "elsewhere");
    await h.publish("p2");
    h.answers.at.set("/old", MOVED);
    await h.drain();
    expect(h.pageFiles()).not.toContain("site/old/index.html");
    h.clock.at += 10 * 60_000;
    expectOk(await h.delivery.resumeStale());
    expect(expectOk(await h.delivery.readStaleStatus())).toMatchObject({
      orphans: { count: 0 },
      withheld: { redirected: 1 },
    });
    expect(expectOk(await h.delivery.readTypeStatus("pages")).withheld).toMatchObject({
      outputs: [{ filesKept: false }],
    });
  });

  it("does not own its path once its files are removed", async () => {
    const h = await publishedThenWithheld({ redirectedFiles: "remove" });
    expectOk(await h.delivery.checkBuild("b1"));
    await h.drain();
    h.blobs.files.set("site/old/index.html", "left over");
    h.clock.at += 10 * 60_000;
    expectOk(await h.delivery.resumeStale());
    expect(expectOk(await h.delivery.readStaleStatus()).orphans).toMatchObject({ count: 1 });
  });

  it("does not hold back the one-time removal of orphaned files", async () => {
    const h = await publishedThenWithheld();
    h.put("p2", "other");
    await h.publish("p2");
    await h.db.deleteMany(STATE, { id: "orphans" });
    expectOk(await h.delivery.checkBuild("b1"));
    await h.drain();
    h.clock.at += 10 * 60_000;
    expectOk(await h.delivery.resumeStale());
    expect(expectOk(await h.db.findOne(STATE, { id: "orphans" }))).not.toBeNull();
  });

  it("is rendered again by markAll, a new build and a move", async () => {
    const h = await publishedThenWithheld({ redirectedFiles: "remove" });
    expect(
      expectOk(await h.delivery.markMoved([{ type: "pages", id: "p1", locale: "", from: "/a", to: "/old" }])),
    ).toEqual({ marked: 1 });
    await h.drain();
    expect(expectOk(await h.delivery.markAll("pages"))).toEqual({ marked: 1 });
    h.answers.at.clear();
    await h.drain();
    expect(await h.row("p1")).toMatchObject({ state: "live", withheld: null });
    expect(h.pageFiles()).toEqual(["site/old/index.html"]);
  });
});

describe("delivery/static: markPaths, markWithheld and servedPaths", () => {
  async function mixed(redirectedFiles: "keep" | "remove" = "keep") {
    const h = await harness({ redirectedFiles });
    for (const [id, slug] of [
      ["a", "live"],
      ["b", "error"],
      ["c", "moved"],
      ["d", "gone"],
      ["e", "draft"],
      ["f", "untouched"],
    ] as const)
      h.put(id, slug);
    for (const id of ["a", "b", "c", "d", "e", "f"]) await h.publish(id);
    h.answers.failing.add("/error");
    await h.publish("b");
    h.answers.failing.clear();
    h.answers.at.set("/moved", MOVED);
    h.answers.at.set("/gone", GONE);
    await h.publish("c");
    await h.publish("d");
    h.put("e", "draft", "draft");
    await h.publish("e");
    await h.db.updateMany<StatusRow>(STATUS, {}, { staleToken: null, staleAt: null, staleRetryAt: null });
    return h;
  }

  it("lists every live, failed and withheld path", async () => {
    const h = await mixed();
    expect(expectOk(await h.delivery.servedPaths())).toEqual({
      paths: ["/live", "/error", "/moved", "/gone", "/untouched"],
    });
  });

  it("marks the live, failed and gone outputs at the given paths, no draft and no redirected one", async () => {
    const h = await mixed();
    expect(expectOk(await h.delivery.markPaths(["/live", "/error", "/moved", "/gone", "/draft", "/nowhere"]))).toEqual({
      marked: 3,
    });
    expect(await h.marked()).toEqual(["a", "b", "d"]);
  });

  it("marks every output withheld for the reason and no other", async () => {
    const h = await mixed();
    expect(expectOk(await h.delivery.markWithheld("redirected"))).toEqual({ marked: 1 });
    expect(await h.marked()).toEqual(["c"]);
    expect(expectOk(await h.delivery.markWithheld("gone"))).toEqual({ marked: 1 });
    expect(await h.marked()).toEqual(["c", "d"]);
  });

  it.each(["keep", "remove"] as const)(
    "brings a page back once the address is no longer redirected (%s)",
    async (redirectedFiles) => {
      const h = await mixed(redirectedFiles);
      h.answers.at.delete("/moved");
      h.answers.version = 2;
      expectOk(await h.delivery.markWithheld("redirected"));
      await h.drain();
      expect(await h.row("c")).toMatchObject({ state: "live", withheld: null });
      expect(h.blobs.files.get("site/moved/index.html")).toContain("v2");
    },
  );
});

describe("delivery/static: a withheld answer that is already outdated when it is stored", () => {
  function once(h: Awaited<ReturnType<typeof harness>>, run: () => Promise<void>) {
    h.answers.after = async () => {
      h.answers.after = undefined;
      await run();
    };
  }

  it.each(["live", "never rendered"] as const)(
    "is marked again when the address stops being redirected during the render of a %s page",
    async (before) => {
      const h = await harness();
      h.put("p1", "old");
      if (before === "live") await h.publish("p1");
      h.answers.at.set("/old", MOVED);
      once(h, async () => {
        h.answers.at.clear();
        expect(expectOk(await h.delivery.markWithheld("redirected"))).toEqual({ marked: 0 });
      });
      await h.publish("p1");
      expect(await h.marked()).toEqual(["p1"]);
      expect(expectOk(await h.delivery.readStaleStatus())).toMatchObject({ stale: 1, failed: 0 });
      await h.drain();
      expect(await h.row("p1")).toMatchObject({ state: "live", withheld: null, staleToken: null });
      expect(h.pageFiles()).toEqual(["site/old/index.html"]);
    },
  );

  it("is marked by reason when its render stores between the path marks and the reason marks", async () => {
    const h = await harness();
    h.put("p1", "old");
    await h.publish("p1");
    h.answers.at.set("/old", MOVED);
    once(h, async () => {
      h.answers.at.clear();
      expectOk(await h.delivery.markPaths([]));
    });
    await h.publish("p1");
    expect(expectOk(await h.delivery.markWithheld("redirected"))).toEqual({ marked: 1 });
    await h.drain();
    expect(await h.row("p1")).toMatchObject({ state: "live" });
  });

  it("is not marked by another reason or an unrelated change during its render", async () => {
    const h = await harness();
    h.put("p1", "old");
    h.answers.at.set("/old", MOVED);
    once(h, async () => {
      expectOk(await h.delivery.markWithheld("gone"));
      expectOk(await h.delivery.markDependents("pages", ["other"]));
    });
    await h.publish("p1");
    expect(await h.marked()).toEqual([]);
  });

  it.each(["keep", "remove"] as const)(
    "marks the page again when a live render loses against it (%s)",
    async (redirectedFiles) => {
      const h = await harness({ redirectedFiles });
      h.put("p1", "old");
      await h.publish("p1");
      once(h, async () => {
        h.answers.at.set("/old", MOVED);
        await h.publish("p1");
      });
      expect(await h.publish("p1")).toMatchObject({ state: "withheld", stale: true, staleFailed: false });
      expect(await h.marked()).toEqual(["p1"]);
      await h.drain();
      expect(await h.marked()).toEqual([]);
      expect(await h.row("p1")).toMatchObject({ state: "withheld", staleAttempts: 0 });
    },
  );

  async function coverByRule(h: Awaited<ReturnType<typeof harness>>, path: string) {
    h.answers.at.set(path, MOVED);
    const { paths } = expectOk(await h.delivery.servedPaths());
    expectOk(await h.delivery.markPaths(paths.filter((served) => served === path)));
    expectOk(await h.delivery.markWithheld("redirected"));
  }

  it.each([
    ["first publish", "keep"],
    ["first publish", "remove"],
    ["move", "keep"],
    ["move", "remove"],
  ] as const)(
    "marks a live page once when a rule covers its new path during the render (%s, %s)",
    async (kind, redirectedFiles) => {
      const h = await harness({ redirectedFiles });
      h.put("p1", "old");
      if (kind === "move") {
        await h.publish("p1");
        h.put("p1", "new");
      }
      const path = kind === "move" ? "/new" : "/old";
      once(h, () => coverByRule(h, path));
      expect(await h.publish("p1")).toMatchObject({ state: "live", path, stale: true, staleFailed: false });
      expect(await h.marked()).toEqual(["p1"]);
      await h.drain();
      expect(await h.marked()).toEqual([]);
      expect(await h.row("p1")).toMatchObject({ state: "withheld", path, staleAttempts: 0 });
      expect(h.pageFiles()).toEqual(redirectedFiles === "keep" ? [`site${path}/index.html`] : []);
    },
  );

  it("does not mark a live render at the path its row already holds", async () => {
    const h = await harness();
    h.put("p1", "old");
    await h.publish("p1");
    once(h, async () => {
      expectOk(await h.delivery.markWithheld("redirected"));
    });
    await h.publish("p1");
    expect(await h.marked()).toEqual([]);
  });

  it("leaves other renders alone, also one whose dependencies are unknown", () => {
    const change = { type: WITHHELD_CHANGE, ids: ["redirected"] };
    const self = { type: "pages", docId: "p1", locale: "" };
    expect(touches(null, change, self, "/old", null)).toBe(false);
    expect(touches([], change, self, null, "redirected")).toBe(true);
    expect(touches([], change, self, null, "gone")).toBe(false);
  });
});

describe("delivery/static: marking by reason before the served paths are read", () => {
  const points = [
    "before the reason marks",
    "between the reason marks and the served paths",
    "between the served paths and the path marks",
  ] as const;
  const cases = (["first publish", "move"] as const).flatMap((kind) =>
    (["keep", "remove"] as const).flatMap((files) =>
      (["added", "removed"] as const).flatMap((rule) => points.map((point) => [kind, files, rule, point] as const)),
    ),
  );

  it.each(cases)(
    "settles a %s (%s) when the rule is %s and the render commits %s",
    async (kind, redirectedFiles, rule, point) => {
      const h = await harness({ redirectedFiles });
      h.put("p1", "old");
      if (kind === "move") {
        await h.publish("p1");
        h.put("p1", "new");
      }
      const path = kind === "move" ? "/new" : "/old";
      if (rule === "removed") h.answers.at.set(path, MOVED);
      let release = () => {};
      let arrive = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      h.answers.after = async () => {
        h.answers.after = undefined;
        arrive();
        await gate;
      };
      const publishing = h.publish("p1");
      await reached;
      if (rule === "removed") h.answers.at.clear();
      else h.answers.at.set(path, MOVED);
      const commitAt = async (at: (typeof points)[number]) => {
        if (at !== point) return;
        release();
        await publishing;
      };
      await commitAt("before the reason marks");
      expectOk(await h.delivery.markWithheld("redirected"));
      await commitAt("between the reason marks and the served paths");
      const { paths } = expectOk(await h.delivery.servedPaths());
      await commitAt("between the served paths and the path marks");
      expectOk(await h.delivery.markPaths(paths.filter((served) => h.answers.at.has(served))));
      await h.drain();
      expect(await h.marked()).toEqual([]);
      expect(await h.row("p1")).toMatchObject({ state: rule === "added" ? "withheld" : "live", path });
    },
  );

  it("logs how many outputs it marked", async () => {
    const h = await publishedThenWithheld();
    expectOk(await h.delivery.markWithheld("redirected"));
    expect(h.infos).toContainEqual({
      message: "delivery/static: marked the withheld outputs for a re-render",
      data: { reason: "redirected", marked: 1 },
    });
  });
});

describe("delivery/static: a routing change at an address withheld as gone", () => {
  async function cover(h: Awaited<ReturnType<typeof harness>>) {
    expectOk(await h.delivery.markWithheld("redirected"));
    const { paths } = expectOk(await h.delivery.servedPaths());
    expectOk(await h.delivery.markPaths(paths.filter((served) => h.answers.at.has(served))));
  }

  it.each(["keep", "remove"] as const)(
    "renders the page again once, which then says redirected (%s)",
    async (redirectedFiles) => {
      const h = await publishedThenWithheld({ redirectedFiles }, GONE);
      h.answers.at.set("/old", MOVED);
      await cover(h);
      expect(await h.marked()).toEqual(["p1"]);
      await h.drain();
      expect(await h.marked()).toEqual([]);
      expect(await h.row("p1")).toMatchObject({ state: "withheld", withheld: MOVED_RECORD, staleAttempts: 0 });
    },
  );

  it("settles after one render while the site keeps answering gone", async () => {
    const h = await publishedThenWithheld({}, GONE);
    await cover(h);
    await h.drain();
    expect(await h.marked()).toEqual([]);
    expect(await h.row("p1")).toMatchObject({ state: "withheld", withheld: { reason: "gone" } });
  });

  const points = [
    "before the reason marks",
    "between the reason marks and the served paths",
    "between the served paths and the path marks",
    "after the path marks",
  ] as const;
  const cases = (["publish", "re-render"] as const).flatMap((kind) =>
    (["keep", "remove"] as const).flatMap((files) => points.map((point) => [kind, files, point] as const)),
  );

  it.each(cases)(
    "withdraws a page that a %s brings back while a rule covers it (%s, commit %s)",
    async (kind, redirectedFiles, point) => {
      const h = await publishedThenWithheld({ redirectedFiles }, GONE);
      h.answers.at.clear();
      if (kind === "re-render") expectOk(await h.delivery.markAll("pages"));
      let release = () => {};
      let arrive = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        arrive = resolve;
      });
      h.answers.after = async () => {
        h.answers.after = undefined;
        arrive();
        await gate;
      };
      const rendering = kind === "publish" ? h.publish("p1") : h.drain();
      await reached;
      h.answers.at.set("/old", MOVED);
      const commitAt = async (at: (typeof points)[number]) => {
        if (at !== point) return;
        release();
        await rendering;
      };
      await commitAt("before the reason marks");
      expectOk(await h.delivery.markWithheld("redirected"));
      await commitAt("between the reason marks and the served paths");
      const { paths } = expectOk(await h.delivery.servedPaths());
      await commitAt("between the served paths and the path marks");
      expectOk(await h.delivery.markPaths(paths.filter((served) => h.answers.at.has(served))));
      await commitAt("after the path marks");
      await h.drain();
      expect(await h.marked()).toEqual([]);
      expect(await h.row("p1")).toMatchObject({ state: "withheld", withheld: MOVED_RECORD });
    },
  );
});
