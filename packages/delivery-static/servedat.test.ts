import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { renderFailed } from "@michaelthielemann/kestrel-contracts/helpers/renderer";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer, RenderWithheld } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { createFakePersistence, matchesFilter } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { findManyOf } from "@michaelthielemann/kestrel-contracts/testing/findMany";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, PATHS_CHANGED, STATUS, type Delivery, type StatusRow } from "./impl.ts";
import { configSchema } from "./module.ts";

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

const site: Site = {
  resolve: () => Promise.reject(new Error("n/a")),
  pathOf: (_type, document) => (typeof document.slug === "string" && document.slug !== "" ? `/${document.slug}` : null),
  resolveLinks: async (_type, document) => ok(document),
};

function fakeContent() {
  const rows = new Map<string, ContentDocument>();
  const unused = () => Promise.reject(new Error("n/a"));
  const content: Content = {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    get: async (_type, id) => ok((id === undefined ? undefined : rows.get(id)) ?? null),
    async list(_type, filter = {}, options = {}) {
      const all = [...rows.values()].filter((row) => matchesFilter(row, filter));
      return ok({
        items: all.slice(options.offset ?? 0, (options.offset ?? 0) + (options.limit ?? all.length)),
        total: all.length,
      });
    },
    create: unused,
    set: unused,
    update: unused,
    remove: unused,
    removeTranslation: unused,
  };
  const put = (id: string, slug: string, status = "published") =>
    rows.set(id, { id, createdAt: 1, updatedAt: 1, slug, title: id, status });
  return { content, put };
}

function fakeBlobs(): Blobstore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    async put(key, data) {
      files.set(key, new TextDecoder().decode(data));
      return ok();
    },
    get: async (key) => ok(files.has(key) ? new TextEncoder().encode(files.get(key)) : null),
    async remove(key) {
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, size: value.length }))),
  };
}

interface Options {
  render?: "events" | "background";
  redirectedFiles?: "keep" | "remove";
  db?: Persistence;
  emit?: (name: string) => Promise<void>;
  withoutEvents?: boolean;
  localStart?: boolean;
}

const open: Delivery[] = [];
afterEach(async () => {
  for (const delivery of open.splice(0)) await delivery.close();
});

async function harness({
  render = "events",
  redirectedFiles,
  db = createFakePersistence(),
  emit,
  withoutEvents,
  localStart = false,
}: Options = {}) {
  const { content, put } = fakeContent();
  const blobs = fakeBlobs();
  const raised: unknown[] = [];
  const errors: string[] = [];
  const failing = new Set<string>();
  const withheld = new Map<string, RenderWithheld>();
  const renderer: Renderer = {
    formats: () => ["html"],
    render: async ({ path, document }) =>
      failing.has(path)
        ? err(renderFailed("boom"))
        : ok(
            withheld.get(path) ?? {
              kind: "rendered",
              data: `<main>${String(document.title)} at ${path}</main>`,
              contentType: "text/html",
              extension: "html",
            },
          ),
  };
  const events = {
    emit: async (name: string, data: Record<string, unknown>) => {
      if (name !== PATHS_CHANGED) return;
      raised.push(data);
      await emit?.(name);
    },
    on: () => () => {},
  };
  const logger: Logger = { step() {}, info() {}, error: (message) => void errors.push(message) };
  const config = configSchema.parse({
    types: { pages: {} },
    precompress: false,
    sitemap: false,
    robots: false,
    dependencies: { render, indexesDelayMs: 40, backoffSeconds: [0] },
    ...(redirectedFiles === undefined ? {} : { redirectedFiles }),
  });
  const delivery = await createDeliveryStatic(config, {
    content,
    site,
    renderer,
    blobs,
    db,
    logger,
    localStart,
    ...(withoutEvents === true ? {} : { events }),
  });
  open.push(delivery);
  const publish = async (id: string) => expectOk(await delivery.publish("pages", id))[0];
  const servedAt = async (...ids: string[]) =>
    expectOk(await delivery.deliveredPaths(ids.map((docId) => ({ type: "pages", docId, locale: "" }))));
  return { delivery, put, blobs, db, raised, errors, failing, withheld, publish, servedAt };
}

const at = (path: string | null) => ({ delivered: true, path });

describe("delivery/static: where a page is served", () => {
  it("names the address of the files each page has at that moment, in the order asked", async () => {
    const { put, publish, failing, withheld, servedAt, delivery } = await harness();
    put("live", "live");
    put("moved", "before");
    put("draft", "draft", "draft");
    put("never", "never");
    put("away", "away");
    failing.add("/never").add("/after");
    withheld.set("/away", { kind: "withheld", reason: "redirected", target: "/elsewhere" });
    for (const id of ["live", "moved", "draft", "never", "away"]) await publish(id);
    put("moved", "after");
    await publish("moved");
    expect(await servedAt("never", "live", "moved", "draft", "away", "unknown", "live")).toEqual([
      at(null),
      at("/live"),
      at("/before"),
      at(null),
      at(null),
      at(null),
      at("/live"),
    ]);
    expect(
      expectOk(
        await delivery.deliveredPaths([
          { type: "news", docId: "live", locale: "" },
          { type: "pages", docId: "live", locale: "fr" },
        ]),
      ),
    ).toEqual([{ delivered: false }, { delivered: false }]);
  });

  it("names the address of a withheld page while its files are kept", async () => {
    const { put, publish, withheld, servedAt } = await harness({ redirectedFiles: "keep" });
    put("p", "kept");
    await publish("p");
    withheld.set("/kept", { kind: "withheld", reason: "redirected", target: "/elsewhere" });
    await publish("p");
    expect(await servedAt("p")).toEqual([at("/kept")]);
  });

  it("answers for more pages than one query holds", async () => {
    const { put, publish, servedAt } = await harness();
    const ids = Array.from({ length: 450 }, (_, i) => `p${i}`);
    for (const id of ids) {
      put(id, id);
      await publish(id);
    }
    expect(await servedAt(...ids)).toEqual(ids.map((id) => at(`/${id}`)));
  });

  it("answers TRANSIENT when the status cannot be read", async () => {
    const db = createFakePersistence();
    let broken = false;
    const { delivery } = await harness({
      db: {
        ...db,
        findMany: findManyOf(async (collection, filter, options) =>
          broken ? err(failure("TRANSIENT", "the disk does not answer")) : db.findMany(collection, filter, options),
        ),
      },
    });
    broken = true;
    expect(
      expectErr(await delivery.deliveredPaths([{ type: "pages", docId: "p", locale: "" }]), "TRANSIENT").message,
    ).toContain("the disk does not answer");
    broken = false;
  });
});

describe("delivery/static: delivery.pathsChanged", () => {
  it("is raised when a page begins to be served, moves or goes, and not for a render that changes no address", async () => {
    const { put, publish, failing, raised } = await harness();
    const rendered = async (slug: string, status?: string): Promise<number> => {
      raised.length = 0;
      put("p", slug, status);
      await publish("p");
      return raised.length;
    };
    expect(await rendered("one")).toBe(1);
    expect(raised).toEqual([{ coalesceKey: "paths" }]);
    expect(await rendered("one")).toBe(0);
    failing.add("/two");
    expect(await rendered("two")).toBe(0);
    failing.clear();
    expect(await rendered("two")).toBe(1);
    expect(await rendered("two", "draft")).toBe(1);
    expect(await rendered("two", "draft")).toBe(0);
  });

  it("is raised once for the renders of one window in the background, also after a window that passed", async () => {
    const { put, publish, raised } = await harness({ render: "background" });
    const ids = ["a", "b", "c", "d"];
    for (const id of ids) {
      put(id, id);
      await publish(id);
    }
    await expect.poll(() => raised).toEqual([{ coalesceKey: "paths" }]);
    put("a", "moved");
    await publish("a");
    await expect.poll(() => raised).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(raised).toHaveLength(2);
  });

  it("is raised again when nobody could take it", async () => {
    let refused = 0;
    const { put, publish, raised, errors } = await harness({
      render: "background",
      emit: async () => (refused++ === 0 ? Promise.reject(new Error("the queue is closed")) : undefined),
    });
    put("p", "one");
    await publish("p");
    await expect.poll(() => raised, { timeout: 5000 }).toHaveLength(2);
    expect(errors).toEqual(["delivery/static: delivery.pathsChanged could not be raised and is raised again"]);
  });

  it.each(["background", "events"] as const)(
    "is raised once after a start that asks for it, but in no local start (%s)",
    async (render) => {
      const { delivery, raised } = await harness({ render });
      const local = await harness({ render, localStart: true });
      for (const started of [delivery, delivery, local.delivery]) started.announcePathsAfterStart();
      expect(raised).toEqual([]);
      await expect.poll(() => raised, { timeout: 5000 }).toEqual([{ coalesceKey: "paths" }]);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect([raised.length, local.raised.length]).toEqual([1, 0]);
    },
  );

  it("is left out without an events module", async () => {
    const { put, publish, errors } = await harness({ render: "background", withoutEvents: true });
    put("p", "one");
    expect(await publish("p")).toMatchObject({ state: "live" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(errors).toEqual([]);
  });
});

describe("delivery/static: a page rendered at an address another page still named", () => {
  it("takes the address off the page whose render failed, and gives nothing of the new page away", async () => {
    const { put, publish, failing, servedAt, blobs, delivery } = await harness();
    put("old", "x");
    await publish("old");
    failing.add("/y");
    put("old", "y");
    expect(await publish("old")).toMatchObject({ state: "error", path: "/x", failedPath: "/y" });
    put("new", "x");
    expect(await publish("new")).toMatchObject({ state: "live", path: "/x" });
    expect(expectOk(await delivery.status("pages", "old"))).toMatchObject([
      { state: "error", path: null, failedPath: "/y", reason: "render-failed", stale: true },
    ]);
    expect(await servedAt("old", "new")).toEqual([at(null), at("/x")]);
    expect(await publish("old")).toMatchObject({ state: "error", path: null });
    failing.clear();
    expect(await publish("old")).toMatchObject({ state: "live", path: "/y" });
    expect([...blobs.files].sort()).toEqual([
      ["x/index.html", "<main>new at /x</main>"],
      ["y/index.html", "<main>old at /y</main>"],
    ]);
  });

  it("does not let a page keep an address whose file another one has replaced before its own render failed", async () => {
    const { put, publish, failing } = await harness();
    put("old", "x");
    await publish("old");
    put("old", "y");
    put("new", "x");
    await publish("new");
    failing.add("/y");
    expect(await publish("old")).toMatchObject({ state: "error", path: null, failedPath: "/y" });
  });

  it("lets a page keep the address its own file lies at, although an older status names it too", async () => {
    const { put, publish, failing, db, blobs } = await harness();
    put("first", "x");
    await publish("first");
    put("first", "y");
    put("second", "x");
    await publish("second");
    failing.add("/x");
    expect(await publish("second")).toMatchObject({ state: "error", path: "/x" });
    expect(expectOk(await db.findOne<StatusRow>(STATUS, { docId: "first" }))).toMatchObject({
      state: "live",
      path: "/x",
    });
    expect(await publish("first")).toMatchObject({ state: "live", path: "/y" });
    expect(blobs.files.get("x/index.html")).toBe("<main>second at /x</main>");
  });
});
