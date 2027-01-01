import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { customFailure, err, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import {
  createSiteDefault,
  createSitePaths,
  routesConfig,
  type Move,
} from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { DEPENDENCIES, STATE } from "./constants.ts";
import { createDeliveryStatic, keyFor, STATUS, type Delivery, type StatusRow } from "./impl.ts";
import { configSchema } from "./module.ts";
import { processOn, type Process } from "./process.fixture.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        body: { type: "richtext", localized: true },
        parent: { type: "ref", to: "pages" },
      },
    },
    posts: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
      },
    },
    settings: {
      kind: "single",
      fields: { title: { type: "text" }, description: { type: "text" }, mounts: { type: "json" } },
    },
  },
};

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

function memoryBlobs(): Blobstore & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    async put(key, data) {
      files.set(key, typeof data === "string" ? data : new TextDecoder().decode(data));
      return ok();
    },
    async get(key) {
      const file = files.get(key);
      return ok(file === undefined ? null : new TextEncoder().encode(file));
    },
    async remove(key) {
      files.delete(key);
      return ok();
    },
    async move(from, to) {
      const file = files.get(from);
      if (file !== undefined) files.set(to, file);
      files.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok([...files].filter(([k]) => k.startsWith(prefix)).map(([key, v]) => ({ key, size: v.length })));
    },
  };
}

const renderer: Renderer = {
  formats: () => ["html"],
  async render(input) {
    return ok({
      kind: "rendered",
      data: `<h1>${String(input.document.title)}</h1>${typeof input.document.body === "string" ? input.document.body : ""}`,
      contentType: "text/html",
      extension: "html",
    });
  },
};

async function routedDelivery(
  failing: ReadonlySet<string> = new Set(),
  options: {
    sharedStore?: boolean;
    rendering?: (path: string) => Promise<void>;
    movedFilesSeconds?: number;
    redirected?: ReadonlySet<string>;
  } = {},
) {
  const refusing: Renderer = {
    ...renderer,
    async render(input) {
      await options.rendering?.(input.path);
      if (options.redirected?.has(input.path) === true)
        return ok({ kind: "withheld", reason: "redirected", target: "/elsewhere" });
      return failing.has(input.path)
        ? err(customFailure("RENDER_FAILED", 502, `cannot render ${input.path}`))
        : renderer.render(input);
    },
  };
  const db = createFakePersistence();
  const content = await createContentDefault(model, db);
  const moves: Move[] = [];
  const events: Events = {
    async emit(_name, data) {
      moves.push(...boundaryCast<Move[]>(data.moves, "json"));
    },
    on: () => () => {},
  };
  const paths = await createSitePaths(
    routesConfig({
      routes: {
        pages: { home: "home", liveWhen: { status: "published" }, parentField: "parent" },
        posts: { liveWhen: { status: "published" } },
      },
    }),
    { content, db, events, logger: silentLogger },
  );
  const site = createSiteDefault(content, paths);
  const blobs = memoryBlobs();
  const config = configSchema.parse({
    movedFilesSeconds: options.movedFilesSeconds ?? 0,
    types: { pages: {} },
    prefix: "site/",
    dependencies: { render: "background" },
  });
  const start = (stores: Pick<Process, "db" | "blobs"> = { db, blobs }): Promise<Delivery> =>
    createDeliveryStatic(config, {
      content,
      site,
      renderer: refusing,
      db: stores.db,
      blobs: stores.blobs,
      sharedStore: options.sharedStore === true,
      logger: silentLogger,
      events: { emit: async () => {}, on: () => () => {} },
    });
  const delivery = await start();
  instances.push(delivery);

  const save = async (write: () => Promise<string>, type = "pages"): Promise<string> => {
    const runId = randomUUID();
    let id = "";
    const outcome = await db.scope({ pipeline: "test", group: 1 }, async () => {
      id = await write();
      expectOk(await paths.index(type, id, runId));
      return "commit";
    });
    expect(outcome).toEqual({ kind: "settled", verdict: "commit" });
    await paths.announce(runId);
    return id;
  };
  const create = (fields: Record<string, unknown>) =>
    save(async () => expectOk(await content.create("pages", fields)).id);
  const update = (id: string, patch: Record<string, unknown>, locale?: string) =>
    save(async () => expectOk(await content.update("pages", id, patch, locale === undefined ? {} : { locale })).id);
  const html = (path: string): string | null => blobs.files.get(keyFor("site/", path, "html")) ?? null;
  const marked = async (): Promise<string[]> =>
    expectOk(
      await db.findMany<StatusRow>(STATUS, { staleToken: { ne: null } }, { sort: { docId: "asc", locale: "asc" } }),
    ).items.map((r) => `${r.docId}/${r.locale}`);
  const settle = async (): Promise<void> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const status = expectOk(await delivery.readStaleStatus());
      if (status.stale === 0 && status.rendering === 0) return;
      if (Date.now() > deadline) throw new Error(`still stale: ${JSON.stringify(status)}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const restart = async (): Promise<Delivery> => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const next = await start();
    instances.push(next);
    return next;
  };
  return { db, blobs, content, delivery, start, restart, moves, save, create, update, html, marked, settle };
}

describe("delivery/static: re-rendering moved outputs", () => {
  it("a rename marks the renamed page's outputs, and once they are delivered at the new path every page linking to it", async () => {
    const h = await routedDelivery();
    const a = await h.create({ slug: "a", title: "A", status: "published" });
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    const other = await h.create({ slug: "other", title: "Other", status: "published" });
    for (const id of [a, linker, other]) expectOk(await h.delivery.publish("pages", id));
    expect(h.html("/linker")).toContain('href="/a"');
    h.moves.length = 0;

    await h.update(a, { slug: "a-neu" });
    expect(h.moves.map(({ id, from, to }) => ({ id, from, to }))).toEqual([{ id: a, from: "/a", to: "/a-neu" }]);
    expect(expectOk(await h.delivery.markMoved(h.moves))).toEqual({ marked: 1 });
    expect(await h.marked()).toEqual([`${a}/de`]);

    await h.settle();
    expect(h.html("/a")).toBeNull();
    expect(h.html("/a-neu")).toContain("<h1>A</h1>");
    expect(h.html("/linker")).toContain('href="/a-neu"');
    expect(h.html("/other")).toContain("<h1>Other</h1>");
  });

  it("waits before it tries again when the removal of the files a moved page left cannot be recorded", async () => {
    const h = await routedDelivery(new Set(), { movedFilesSeconds: 1 });
    const a = await h.create({ slug: "a", title: "A", status: "published" });
    expectOk(await h.delivery.publish("pages", a));
    await h.update(a, { slug: "a-neu" });
    let tries = 0;
    const updateMany = h.db.updateMany.bind(h.db);
    h.db.updateMany = async (collection, filter, patch) => {
      if (collection !== STATUS || !("removeAt" in patch) || patch.removeAt !== null || "state" in patch)
        return updateMany(collection, filter, patch);
      tries += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return err(customFailure("TRANSIENT", 503, "database or disk is full"));
    };
    expectOk(await h.delivery.publish("pages", a));
    await expect.poll(() => tries, { timeout: 5_000 }).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(tries).toBe(1);
  });

  it("a page linking to a renamed one keeps its link, in each language on its own, until the render at the new path succeeds", async () => {
    const failing = new Set(["/en/a-new"]);
    const h = await routedDelivery(failing);
    const a = await h.create({ slug: "a", title: "A", status: "published" });
    await h.update(a, { slug: "a", title: "A", status: "published" }, "en");
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    await h.update(
      linker,
      { slug: "linker", title: "Linker", status: "published", body: `<a href="kestrel:pages:${a}">A</a>` },
      "en",
    );
    for (const id of [a, linker]) expectOk(await h.delivery.publish("pages", id));
    expect([h.html("/linker"), h.html("/en/linker")]).toEqual([
      expect.stringContaining('href="/a"'),
      expect.stringContaining('href="/en/a"'),
    ]);
    h.moves.length = 0;

    await h.update(a, { slug: "a-neu" }, "de");
    await h.update(a, { slug: "a-new" }, "en");
    expectOk(await h.delivery.markMoved(h.moves));
    await expect.poll(() => h.html("/linker")).toContain('href="/a-neu"');
    await expect
      .poll(async () =>
        expectOk(await h.delivery.status("pages", a)).map(({ locale, path, staleError }) => [
          locale,
          path,
          staleError !== null,
        ]),
      )
      .toEqual([
        ["de", "/a-neu", false],
        ["en", "/en/a", true],
      ]);
    expect(await h.marked()).toEqual([`${a}/en`]);
    expect(h.html("/en/linker")).toContain('href="/en/a"');

    failing.clear();
    expectOk(await h.delivery.publish("pages", a));
    await h.settle();
    expect(h.html("/en/linker")).toContain('href="/en/a-new"');
  });

  it("marks the linking pages before the new path of the renamed one is stored, so a process that ends in between loses none", async () => {
    const h = await routedDelivery();
    const a = await h.create({ slug: "a", title: "A", status: "published" });
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    for (const id of [a, linker]) expectOk(await h.delivery.publish("pages", id));
    await h.update(a, { slug: "a-neu" });
    const markedBefore: string[][] = [];
    const updateMany = h.db.updateMany.bind(h.db);
    h.db.updateMany = async (collection, filter, patch) => {
      if (collection === STATUS && "path" in patch && patch.path === "/a-neu") markedBefore.push(await h.marked());
      return updateMany(collection, filter, patch);
    };
    expectOk(await h.delivery.publish("pages", a));
    expect(markedBefore[0]).toContain(`${linker}/de`);
    await h.settle();
    expect(h.html("/linker")).toContain('href="/a-neu"');
  });

  it("a render that is not stored, because another process has renamed the page again, renders no linking page", async () => {
    const rendered: string[] = [];
    let renameAgain: (() => Promise<unknown>) | null = null;
    const h = await routedDelivery(new Set(), {
      sharedStore: true,
      rendering: async (path) => {
        rendered.push(path);
        const rename = path === "/a-neu" ? renameAgain : null;
        renameAgain = null;
        await rename?.();
      },
    });
    const a = await h.create({ slug: "a", title: "A", status: "published" });
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    for (const id of [a, linker]) expectOk(await h.delivery.publish("pages", id));
    await h.update(a, { slug: "a-neu" });
    renameAgain = () => h.update(a, { slug: "a-drei" });
    rendered.length = 0;

    expectOk(await h.delivery.publish("pages", a));
    await expect.poll(() => h.html("/linker")).toContain('href="/a-drei"');
    await h.settle();
    expect(rendered).toEqual(["/a-neu", "/a-drei", "/linker"]);
    expect([h.html("/a"), h.html("/a-neu")]).toEqual([null, null]);
  });

  it("a page linking to one that is published for the first time shows no link until that one is delivered", async () => {
    const failing = new Set(["/a"]);
    const h = await routedDelivery(failing);
    const a = await h.create({ slug: "a", title: "A", status: "draft" });
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    expectOk(await h.delivery.publish("pages", linker));
    await h.update(a, { status: "published" });
    expectOk(await h.delivery.publish("pages", a));
    expectOk(await h.delivery.markDependents("pages", [a]));
    expect(await h.marked()).toEqual([`${a}/de`]);
    expect(h.html("/linker")).not.toContain('href="/a"');

    failing.clear();
    expectOk(await h.delivery.publish("pages", a));
    await h.settle();
    expect(h.html("/linker")).toContain('href="/a"');
  });

  it("a page linking to one that is published for the first time shows its address when a redirect answers there", async () => {
    const h = await routedDelivery(new Set(), { redirected: new Set(["/a"]) });
    const a = await h.create({ slug: "a", title: "A", status: "draft" });
    const linkers = [];
    for (const slug of ["before", "after"])
      linkers.push(
        await h.create({ slug, title: slug, status: "published", body: `<a href="kestrel:pages:${a}">A</a>` }),
      );
    const [before = "", after = ""] = linkers;
    expectOk(await h.delivery.publish("pages", before));
    await h.update(a, { status: "published" });
    expectOk(await h.delivery.markDependents("pages", [a]));
    expectOk(await h.delivery.publish("pages", a));
    await h.settle();
    expect(h.html("/before")).toContain('href="/a"');

    await h.update(a, { status: "draft" });
    expectOk(await h.delivery.publish("pages", after));
    await h.update(a, { status: "published" });
    expectOk(await h.delivery.markDependents("pages", [a]));
    await h.settle();
    expect(h.html("/after")).toContain('href="/a"');
  });

  it("a page linking to a document of a type that is not delivered shows its address as soon as it is published", async () => {
    const h = await routedDelivery();
    const post = await h.save(
      async () => expectOk(await h.content.create("posts", { slug: "p", title: "P", status: "draft" })).id,
      "posts",
    );
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:posts:${post}">P</a>`,
    });
    expectOk(await h.delivery.publish("pages", linker));
    expect(h.html("/linker")).not.toContain('href="/p"');
    await h.save(
      async () => expectOk(await h.content.update("posts", post, { status: "published" }, { locale: "de" })).id,
      "posts",
    );
    expectOk(await h.delivery.markDependents("posts", [post]));
    await h.settle();
    expect(h.html("/linker")).toContain('href="/p"');
  });

  it("renders a linking page once when the linked one is delivered for the first time while that render runs", async () => {
    const rendered: string[] = [];
    let begin = () => {};
    const begun = new Promise<void>((resolve) => (begin = resolve));
    let deliver = () => {};
    const delivered = new Promise<void>((resolve) => (deliver = resolve));
    const h = await routedDelivery(new Set(), {
      rendering: async (path) => {
        rendered.push(path);
        if (!rendered.includes("/a") || path !== "/linker") return;
        begin();
        await delivered;
      },
    });
    const a = await h.create({ slug: "a", title: "A", status: "draft" });
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    expectOk(await h.delivery.publish("pages", linker));
    await h.update(a, { status: "published" });
    rendered.length = 0;
    const updateMany = h.db.updateMany.bind(h.db);
    Object.assign(h.db, {
      updateMany: async (...args: Parameters<typeof updateMany>) => {
        if (args[0] === STATUS && Reflect.get(args[2], "path") === "/a") await begun;
        return updateMany(...args);
      },
    });

    expectOk(await h.delivery.publish("pages", a));
    deliver();
    await h.settle();
    expect(rendered).toEqual(["/a", "/linker"]);
    expect(h.html("/linker")).toContain('href="/a"');
  });

  it.each([
    ["another process", true],
    ["the same process", false],
  ])(
    "a linking page whose render %s ends while the first render of the linked one is stored shows the link",
    async (_who, sharedStore) => {
      let finish = () => {};
      const waiting = new Promise<void>((resolve) => (finish = resolve));
      let started = () => {};
      const rendering = new Promise<void>((resolve) => (started = resolve));
      const h = await routedDelivery(new Set(), {
        sharedStore,
        rendering: async (path) => {
          if (path !== "/linker") return;
          started();
          await waiting;
        },
      });
      const a = await h.create({ slug: "a", title: "A", status: "draft" });
      const linker = await h.create({
        slug: "linker",
        title: "Linker",
        status: "published",
        body: `<a href="kestrel:pages:${a}">A</a>`,
      });
      const linking = h.delivery.publish("pages", linker);
      await rendering;
      await h.update(a, { status: "published" });
      const updateMany = h.db.updateMany.bind(h.db);
      Object.assign(h.db, {
        updateMany: async (...args: Parameters<typeof updateMany>) => {
          if (args[0] === STATUS && Reflect.get(args[2], "path") === "/a") {
            finish();
            expectOk(await linking);
            expectOk(await h.delivery.markDependents("pages", [a]));
          }
          return updateMany(...args);
        },
      });

      expectOk(await h.delivery.publish("pages", a));
      await h.settle();
      expect(h.html("/linker")).toContain('href="/a"');
    },
  );

  async function linkingMeanwhile(options: { redirected?: ReadonlySet<string> } = {}) {
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    let started = () => {};
    const rendering = new Promise<void>((resolve) => (started = resolve));
    const h = await routedDelivery(new Set(), {
      ...options,
      rendering: async (path) => {
        if (path !== "/linker") return;
        started();
        await waiting;
      },
    });
    const a = await h.create({ slug: "a", title: "A", status: "draft" });
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    const linking = h.delivery.publish("pages", linker);
    await rendering;
    await h.update(a, { status: "published" });
    let ended: Promise<void> | null = null;
    const linked = (): Promise<void> =>
      (ended ??= (async () => {
        finish();
        expectOk(await linking);
        expectOk(await h.delivery.markDependents("pages", [a]));
      })());
    const updateMany = h.db.updateMany.bind(h.db);
    const stored = { before: linked, after: async () => {} };
    Object.assign(h.db, {
      updateMany: async (...args: Parameters<typeof updateMany>) => {
        const isRow = args[0] === STATUS && Reflect.get(args[2], "path") === "/a";
        if (isRow) await stored.before();
        const updated = await updateMany(...args);
        if (isRow) await stored.after();
        return updated;
      },
    });
    return { ...h, a, linker, linked, stored };
  }

  it("a linking page that waits for the removal of its files shows the link when its render ends while the first render of the linked one is stored", async () => {
    const h = await linkingMeanwhile();
    h.stored.before = async () => {
      await h.linked();
      expectOk(
        await h.db.updateMany<StatusRow>(
          STATUS,
          { docId: h.linker },
          {
            staleToken: "removal:refused",
            staleAt: Date.now(),
            staleRetryAt: Date.now() + 3_600_000,
            staleAttempts: 1,
          },
        ),
      );
    };

    expectOk(await h.delivery.publish("pages", h.a));
    await expect.poll(() => h.html("/linker")).toContain('href="/a"');
  });

  it.each([
    ["delivered", new Set<string>()],
    ["redirected", new Set(["/a"])],
  ])(
    "the recovery pass looks for the linking pages of a page that is %s for the first time until no look fails",
    async (_how, redirected) => {
      const h = await linkingMeanwhile({ redirected });
      const findMany = h.db.findMany.bind(h.db);
      h.stored.after = async () => {
        Object.assign(h.db, {
          findMany: async (...args: Parameters<typeof findMany>) =>
            args[0] === DEPENDENCIES ? err(customFailure("TRANSIENT", 503, "database is locked")) : findMany(...args),
        });
      };
      expectOk(await h.delivery.publish("pages", h.a));
      const next = await h.restart();
      await next.resumeStale();
      Object.assign(h.db, { findMany });
      expect(h.html("/linker")).not.toContain('href="/a"');

      expectOk(await next.resumeStale());
      await expect.poll(() => h.html("/linker")).toContain('href="/a"');
      await h.settle();
      expect(expectOk(await h.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(0);
    },
  );

  it.each([
    ["delivered", new Set<string>()],
    ["redirected", new Set(["/a"])],
  ])(
    "a linking page shows the link whichever write the process ends after that finds the linked one %s for the first time",
    async (_how, redirected) => {
      const lost: number[] = [];
      let writes = Infinity;
      for (let dieAfter = 1; dieAfter <= writes; dieAfter += 1) {
        const h = await linkingMeanwhile({ redirected });
        const process = processOn(h.db, h.blobs);
        const dying = await h.start(process);
        process.interrupt({ dieAfter });
        const published = dying.publish("pages", h.a).then(() => "published" as const);
        const ended = await Promise.race([published, process.died.then(() => "died" as const)]);
        if (ended === "published") writes = process.writes();
        await h.linked();
        const next = await h.restart();
        expectOk(await next.resumeStale());
        expectOk(await next.publish("pages", h.a));
        await h.settle();
        if (h.html("/linker")?.includes('href="/a"') !== true) lost.push(dieAfter);
      }
      expect(writes).toBeGreaterThan(4);
      expect(lost).toEqual([]);
    },
  );

  it("the recovery pass leaves a link at the old address of a page whose render at the new one was noted and never stored", async () => {
    const failing = new Set<string>();
    const h = await routedDelivery(failing);
    const a = await h.create({ slug: "a", title: "A", status: "published" });
    const linker = await h.create({
      slug: "linker",
      title: "Linker",
      status: "published",
      body: `<a href="kestrel:pages:${a}">A</a>`,
    });
    for (const id of [a, linker]) expectOk(await h.delivery.publish("pages", id));
    await h.update(a, { slug: "a-neu" });
    const process = processOn(h.db, h.blobs);
    const dying = await h.start(process);
    const noting = h.db.createOne.bind(h.db);
    let noted = () => {};
    const isNoted = new Promise<void>((resolve) => (noted = resolve));
    Object.assign(h.db, {
      createOne: async (...args: Parameters<typeof noting>) => {
        const created = await noting(...args);
        if (args[0] !== STATE || !args[1].id?.toString().startsWith("lost-render:")) return created;
        noted();
        return new Promise<never>(() => {});
      },
    });
    void dying.publish("pages", a);
    await isNoted;
    Object.assign(h.db, { createOne: noting });
    failing.add("/a-neu");

    const next = await h.restart();
    expectOk(await next.resumeStale());
    expect(await h.marked()).not.toContain(`${linker}/de`);
    expect(h.html("/linker")).toContain('href="/a"');
  });

  const noteOf = (content: string, hashed: boolean) => {
    const key = keyFor("site/", "/a", "html");
    return {
      path: "/a",
      keys: [key],
      ...(hashed ? { hashes: { [key]: createHash("sha256").update(content).digest("hex") } } : {}),
    };
  };

  it.each([
    ["this release", true],
    ["an earlier release", false],
  ])(
    "the recovery pass keeps the file of a moved page until its time, although a note of %s about the render that wrote it is left",
    async (_release, hashed) => {
      const h = await routedDelivery(new Set(), { movedFilesSeconds: 120 });
      const a = await h.create({ slug: "a", title: "A", status: "published" });
      expectOk(await h.delivery.publish("pages", a));
      const written = h.html("/a") ?? "";
      const note = {
        ...noteOf(written, hashed),
        ...(hashed ? { output: { type: "pages", docId: a, locale: "de" } } : {}),
      };
      expectOk(
        await h.db.createOne(STATE, { id: "lost-render:left", value: JSON.stringify(note), seq: null, updatedAt: 0 }),
      );
      await h.update(a, { slug: "a-neu" });
      expectOk(await h.delivery.publish("pages", a));
      expect(h.html("/a")).toBe(written);

      expectOk(await (await h.restart()).resumeStale());
      expect(h.html("/a")).toBe(written);
      expect(h.html("/a-neu")).not.toBeNull();
      expect(expectOk(await h.db.count(STATE, { id: "lost-render:left" }))).toBe(0);
    },
  );

  it("the recovery pass removes what a late render wrote over the file of a moved page", async () => {
    const h = await routedDelivery(new Set(), { movedFilesSeconds: 120 });
    const a = await h.create({ slug: "a", title: "A", status: "published" });
    expectOk(await h.delivery.publish("pages", a));
    await h.update(a, { slug: "a-neu" });
    expectOk(await h.delivery.publish("pages", a));
    h.blobs.files.set(keyFor("site/", "/a", "html"), "<h1>Late</h1>");
    const note = { ...noteOf("<h1>Late</h1>", true), output: { type: "pages", docId: a, locale: "de" } };
    expectOk(
      await h.db.createOne(STATE, { id: "lost-render:late", value: JSON.stringify(note), seq: null, updatedAt: 0 }),
    );

    expectOk(await (await h.restart()).resumeStale());
    expect(h.html("/a")).toBeNull();
    expect(h.html("/a-neu")).not.toBeNull();
  });

  it("renaming a parent re-renders its subpages at their new paths", async () => {
    const h = await routedDelivery();
    const parent = await h.create({ slug: "eltern", title: "Eltern", status: "published" });
    const child = await h.create({ slug: "kind", title: "Kind", status: "published", parent });
    for (const id of [parent, child]) expectOk(await h.delivery.publish("pages", id));
    expect(h.html("/eltern/kind")).toContain("<h1>Kind</h1>");
    h.moves.length = 0;
    await h.update(parent, { slug: "familie" });
    expectOk(await h.delivery.markMoved(h.moves));
    await h.settle();
    expect(h.html("/eltern/kind")).toBeNull();
    expect(h.html("/familie/kind")).toContain("<h1>Kind</h1>");
  });

  function moveMeanwhile(h: Awaited<ReturnType<typeof routedDelivery>>, parent: string) {
    let end = () => {};
    let reach = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const reached = new Promise<void>((resolve) => (reach = resolve));
    let marking: ReturnType<Delivery["markMoved"]> | null = null;
    let held = false;
    return {
      async starts() {
        if (marking !== null) return;
        h.moves.length = 0;
        await h.update(parent, { slug: "familie" });
        marking = h.delivery.markMoved(h.moves);
        await reached;
      },
      async reaches() {
        if (marking === null || held) return;
        held = true;
        reach();
        await ended;
      },
      async ends() {
        end();
        expectOk(await marking!);
        await h.settle();
      },
    };
  }

  it.each([
    ["another process", true],
    ["the same process", false],
  ])(
    "a subpage renamed itself is delivered below its parent when %s marks the parent's move while its new path is stored",
    async (_who, sharedStore) => {
      const h = await routedDelivery(new Set(), { sharedStore });
      const parent = await h.create({ slug: "eltern", title: "Eltern", status: "published" });
      const child = await h.create({ slug: "kind", title: "Kind", status: "published", parent });
      for (const id of [parent, child]) expectOk(await h.delivery.publish("pages", id));
      await h.update(child, { slug: "tochter" });
      const move = moveMeanwhile(h, parent);
      const updateMany = h.db.updateMany.bind(h.db);
      h.db.updateMany = async (collection, filter, patch) => {
        if (collection === STATUS && "path" in patch && patch.path === "/eltern/tochter") await move.starts();
        const done = await updateMany(collection, filter, patch);
        if (collection === STATUS && "staleToken" in patch && !("path" in patch)) await move.reaches();
        return done;
      };

      expectOk(await h.delivery.publish("pages", child));
      await move.ends();
      expect([h.html("/eltern/kind"), h.html("/eltern/tochter")]).toEqual([null, null]);
      expect(h.html("/familie/tochter")).toContain("<h1>Kind</h1>");
    },
  );

  it("a subpage published for the first time is delivered below its parent when the parent's move is marked before its render is stored", async () => {
    const h = await routedDelivery(new Set(), { sharedStore: true });
    const parent = await h.create({ slug: "eltern", title: "Eltern", status: "published" });
    expectOk(await h.delivery.publish("pages", parent));
    const child = await h.create({ slug: "kind", title: "Kind", status: "published", parent });
    const move = moveMeanwhile(h, parent);
    const updateMany = h.db.updateMany.bind(h.db);
    const findMany = h.db.findMany.bind(h.db);
    Object.assign(h.db, {
      updateMany: async (...args: Parameters<typeof updateMany>) => {
        if (args[0] === STATUS && Reflect.get(args[2], "path") === "/eltern/kind") await move.starts();
        return updateMany(...args);
      },
      findMany: async (...args: Parameters<typeof findMany>) => {
        const found = await findMany(...args);
        if (args[0] === STATUS && JSON.stringify(args[1]).includes(child)) await move.reaches();
        return found;
      },
    });

    expectOk(await h.delivery.publish("pages", child));
    await move.ends();
    expect(h.html("/eltern/kind")).toBeNull();
    expect(h.html("/familie/kind")).toContain("<h1>Kind</h1>");
  });

  it("renaming a parent re-renders subpages whose status rows carry ids of an earlier release, after they were rendered again", async () => {
    const h = await routedDelivery();
    const parent = await h.create({ slug: "eltern", title: "Eltern", status: "published" });
    const child = await h.create({ slug: "kind", title: "Kind", status: "published", parent });
    expectOk(await h.delivery.publish("pages", parent));
    const legacyIds: string[] = [];
    for (const locale of ["de", "en"]) {
      const id = randomUUID();
      legacyIds.push(id);
      expectOk(
        await h.db.createOne<StatusRow>(STATUS, {
          id,
          type: "pages",
          docId: child,
          locale,
          state: locale === "de" ? "live" : "draft",
          path: locale === "de" ? "/eltern/kind" : null,
          writtenKeys: {},
          error: null,
          publishedAt: locale === "de" ? 1 : null,
          updatedAt: 1,
          version: 1,
          depSet: null,
          depCount: null,
          staleAt: null,
          staleToken: null,
          staleRetryAt: null,
          staleAttempts: 0,
          staleError: null,
          claimedBy: null,
          claimedAt: null,
        }),
      );
    }
    expectOk(await h.delivery.publish("pages", child));
    const rows = expectOk(await h.db.findMany<StatusRow>(STATUS, { docId: child }, { sort: { locale: "asc" } })).items;
    expect(rows.map((r) => r.id)).toEqual(legacyIds);
    expect(rows.find((r) => r.locale === "de")?.depSet).not.toBeNull();
    expect(h.html("/eltern/kind")).toContain("<h1>Kind</h1>");
    h.moves.length = 0;

    await h.update(parent, { slug: "familie" });
    expectOk(await h.delivery.markMoved(h.moves));
    expect(await h.marked()).toContain(`${child}/de`);
    await h.settle();
    expect(h.html("/eltern/kind")).toBeNull();
    expect(h.html("/familie/kind")).toContain("<h1>Kind</h1>");
  });

  it("renaming the English slug of a parent marks every delivered locale of the parent and its subpages, not only English", async () => {
    const h = await routedDelivery();
    const parent = await h.create({ slug: "eltern", title: "Eltern", status: "published" });
    await h.update(parent, { slug: "parents", title: "Parents", status: "published" }, "en");
    const child = await h.create({ slug: "kind", title: "Kind", status: "published", parent });
    await h.update(child, { slug: "child", title: "Child", status: "published" }, "en");
    const other = await h.create({ slug: "other", title: "Other", status: "published" });
    for (const id of [parent, child, other]) expectOk(await h.delivery.publish("pages", id));
    expect(h.html("/en/parents/child")).toContain("<h1>Child</h1>");
    h.moves.length = 0;

    await h.update(parent, { slug: "family" }, "en");
    expect(h.moves.map(({ id, locale }) => `${id}/${locale}`).sort()).toEqual([`${child}/en`, `${parent}/en`].sort());
    expectOk(await h.delivery.markMoved(h.moves));
    expect(await h.marked()).toEqual([`${child}/de`, `${child}/en`, `${parent}/de`, `${parent}/en`].sort());

    await h.settle();
    expect(h.html("/en/parents/child")).toBeNull();
    expect(h.html("/en/family/child")).toContain("<h1>Child</h1>");
    expect(h.html("/eltern/kind")).toContain("<h1>Kind</h1>");
    expect(h.html("/other")).toContain("<h1>Other</h1>");
  });

  it("swapped slugs leave each page's files at its new path", async () => {
    const h = await routedDelivery();
    const x = await h.create({ slug: "x", title: "X", status: "published" });
    const y = await h.create({ slug: "y", title: "Y", status: "published" });
    for (const id of [x, y]) expectOk(await h.delivery.publish("pages", id));
    h.moves.length = 0;

    await h.update(x, { slug: "zwischen" });
    await h.update(y, { slug: "x" });
    await h.update(x, { slug: "y" });
    expectOk(await h.delivery.markMoved(h.moves));
    await h.settle();
    expect(h.html("/x")).toContain("<h1>Y</h1>");
    expect(h.html("/y")).toContain("<h1>X</h1>");
    expect(h.html("/zwischen")).toBeNull();
  });

  it("an output whose path another page holds is an error without a public path", async () => {
    const h = await routedDelivery();
    const shadowed = await h.create({ slug: "p", title: "P", status: "published" });
    await h.update(shadowed, { title: "P EN", status: "published" }, "en");
    const owner = await h.create({ slug: "q", title: "Q", status: "published" });
    await h.update(owner, { slug: "p", title: "Q EN", status: "published" }, "en");
    const statuses = expectOk(await h.delivery.publish("pages", shadowed));
    expect(statuses.find((s) => s.locale === "en")).toMatchObject({
      state: "error",
      path: null,
      error: "no public path",
    });
    expect(statuses.find((s) => s.locale === "de")).toMatchObject({ state: "live", path: "/p" });
  });

  it("delivers a routed type without a home: no home is named, and a document's slug is never taken for one", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(model, db);
    const paths = await createSitePaths(
      routesConfig({
        routes: {
          pages: { home: "home", liveWhen: { status: "published" } },
          posts: { liveWhen: { status: "published" }, mount: true },
        },
        mounts: { type: "settings", field: "mounts" },
      }),
      { content, db, events: { emit: async () => {}, on: () => () => {} }, logger: silentLogger },
    );
    const site = createSiteDefault(content, paths);
    const blobs = memoryBlobs();
    const config = configSchema.parse({
      movedFilesSeconds: 0,
      types: { posts: {} },
      prefix: "site/",
      dependencies: { render: "background" },
    });
    expect(config.types.posts?.home).toBeUndefined();
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer,
      blobs,
      db,
      logger: silentLogger,
      events: { emit: async () => {}, on: () => () => {} },
    });
    instances.push(delivery);
    const post = expectOk(await content.create("posts", { slug: "home", title: "Home post", status: "published" }));
    expectOk(await paths.index("posts", post.id, "run"));
    await paths.announce("run");
    const statuses = expectOk(await delivery.publish("posts", post.id));
    expect(statuses.find((s) => s.locale === "de")).toMatchObject({ state: "live", path: "/home" });
    expect(blobs.files.get(keyFor("site/", "/home", "html"))).toContain("Home post");
  });
});
