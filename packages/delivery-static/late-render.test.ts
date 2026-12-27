import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, NewDocument } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { findManyOf } from "@michaelthielemann/kestrel-contracts/testing/findMany";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import {
  createDeliveryStatic,
  OUTPUT_STALE,
  STATE,
  STATUS,
  type Delivery,
  type OutputTarget,
  type StatusRow,
} from "./impl.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true },
        title: { type: "text" },
        text: { type: "text" },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};
const OLD = "Zugvogelbeobachtung";
const NEW = "Nachfolgeseite";
const FILE = "site/a/index.html";

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

function gate() {
  let arrive = (): void => {};
  let open = (): void => {};
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { reached, opened, arrive: () => arrive(), open: () => open() };
}

async function setUp(config: Record<string, unknown> = {}) {
  const db = createFakePersistence();
  const content = await createContentDefault(model, db, Date.now, { trashRetentionDays: 30 });
  const files = new Map<string, Uint8Array>();
  const failPut = new Set<string>();
  const hooks: {
    render?: (text: string) => Promise<void>;
    put?: (key: string, text: string) => Promise<void>;
    stored?: (key: string, text: string) => Promise<void>;
  } = {};
  const removed: string[] = [];
  const decode = (key: string, data: Uint8Array): string =>
    new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(data) : data);
  const blobs: Blobstore = {
    async put(key, data) {
      const text = decode(key, data);
      await hooks.put?.(key, text);
      if (failPut.has(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
      files.set(key, data);
      await hooks.stored?.(key, text);
      return ok();
    },
    get: async (key) => ok(files.get(key) ?? null),
    async remove(key) {
      if (files.has(key))
        removed.push(`${key} ${decode(key, files.get(key) ?? new Uint8Array()).includes(NEW) ? NEW : OLD}`);
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  const redirected = new Set<string>();
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ id, document }) {
      const text = String(document.text);
      await hooks.render?.(text);
      if (redirected.has(id)) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      return ok({
        kind: "rendered",
        data: `<main><h1>${String(document.title)}</h1><p>${text}</p></main>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const jobs: OutputTarget[] = [];
  const warnings: Array<{ message: string; data: unknown }> = [];
  const logger: Logger = {
    step() {},
    info() {},
    error() {},
    warn: (message, data) => void warnings.push({ message, data }),
  };
  const clock = { offset: 0 };
  const start = async (more: Record<string, unknown> = {}): Promise<Delivery> => {
    const parsed = configSchema.parse({
      movedFilesSeconds: 0,
      types: { pages: {} },
      prefix: "site/",
      robots: { policy: "allow" },
      precompress: true,
      llms: { full: true },
      search: { enabled: true },
      dependencies: { render: "events" },
      ...config,
      ...more,
    });
    const events = {
      async emit(name: string, data: Record<string, unknown>) {
        if (name === OUTPUT_STALE)
          jobs.push({ type: String(data.type), docId: String(data.docId), locale: String(data.locale) });
      },
      on: () => () => {},
    };
    const delivery = await createDeliveryStatic(
      parsed,
      { content, site: createSiteDefault(content), renderer, blobs, db, logger, events },
      () => Date.now() + clock.offset,
    );
    instances.push(delivery);
    return delivery;
  };
  const delivery = await start();
  const create = async (slug: string, text: string): Promise<string> =>
    expectOk(await content.create("pages", { slug, title: "Titel", text, status: "published" })).id;
  const publish = async (id: string): Promise<void> => void expectOk(await delivery.publish("pages", id));
  const text = (key: string): string => (files.has(key) ? decode(key, files.get(key) ?? new Uint8Array()) : "");
  const work = async (): Promise<void> => {
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) expectOk(await delivery.republishOutput(job));
  };
  const settle = async (): Promise<void> => {
    await work();
    for (const run of ["exportIndexes", "exportLlmsFull", "exportSearchIndex"] as const)
      expectOk(await delivery[run]());
  };
  return {
    db,
    content,
    files,
    failPut,
    hooks,
    removed,
    redirected,
    jobs,
    warnings,
    clock,
    start,
    delivery,
    create,
    publish,
    text,
    work,
    settle,
  };
}

type Site = Awaited<ReturnType<typeof setUp>>;

const EVERYWHERE = [
  FILE,
  `${FILE}.gz`,
  "site/llms-full.txt",
  "site/llms-full.txt.gz",
  "site/_search/und.json",
  "site/_search/und.json.gz",
];

const LEAVES: Record<string, (s: Site, id: string) => Promise<void>> = {
  "was set to draft and renamed": async (s, id) => {
    expectOk(await s.content.update("pages", id, { status: "draft", slug: "alt" }));
    await s.publish(id);
  },
  "moved to another path": async (s, id) => {
    expectOk(await s.content.update("pages", id, { slug: "umgezogen" }));
    await s.publish(id);
  },
  "was deleted": async (s, id) => {
    expectOk(await s.content.remove("pages", id));
    expectOk(await s.delivery.unpublish("pages", id));
  },
  "went to the trash": async (s, id) => {
    expectOk(await s.content.trash!.trash("pages", id, { id: null, name: null }));
    expectOk(await s.content.remove("pages", id));
    expectOk(await s.delivery.unpublish("pages", id));
  },
};

function hold(s: Site, at: "render" | "put", word: string) {
  const held = gate();
  let armed = true;
  const wait = async (text: string): Promise<void> => {
    if (!armed || !text.includes(word)) return;
    armed = false;
    held.arrive();
    await held.opened;
  };
  if (at === "render") s.hooks.render = wait;
  else s.hooks.put = (key, text) => (key === FILE ? wait(text) : Promise.resolve());
  return held;
}

describe("a render that ends after its page left the path and another page took it over", () => {
  for (const [how, leave] of Object.entries(LEAVES)) {
    for (const at of ["render", "put"] as const) {
      it(`leaves nothing of the page that ${how} at the path when the ${at === "put" ? "upload" : "renderer"} was slow`, async () => {
        const s = await setUp();
        const old = await s.create("a", OLD);
        await s.publish(old);
        const held = hold(s, at, OLD);
        const late = s.delivery.publish("pages", old);
        await held.reached;
        await leave(s, old);
        const successor = await s.create("a", NEW);
        await s.publish(successor);
        held.open();
        expectOk(await late);
        if (at === "render") expect(s.text(FILE)).toContain(NEW);
        else expect(s.jobs).toContainEqual({ type: "pages", docId: successor, locale: "" });
        await s.settle();
        for (const file of EVERYWHERE) expect(s.text(file), file).toContain(NEW);
        for (const file of [FILE, `${FILE}.gz`]) expect(s.text(file), file).not.toContain(OLD);
        if (how !== "moved to another path")
          for (const file of EVERYWHERE) expect(s.text(file), file).not.toContain(OLD);
        expect(s.removed.filter((entry) => entry === `${FILE} ${NEW}`)).toEqual([]);
        expect(expectOk(await s.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(0);
        const warned = s.warnings.filter(({ message }) => message.includes("a render of pages/"));
        expect(warned.map(({ data }) => data)).toEqual(
          at === "put" ? [{ path: "/a", late: `pages/${old}`, delivered: [`pages/${successor}`] }] : [],
        );
        for (const { message } of warned) for (const part of ["/a", old, successor]) expect(message).toContain(part);
        expect(JSON.stringify(s.warnings)).not.toContain(OLD);
      });
    }
  }

  it("is noticed by a successor that is rendering at that moment", async () => {
    const s = await setUp();
    const old = await s.create("a", OLD);
    const slow = hold(s, "put", OLD);
    const late = s.delivery.publish("pages", old);
    await slow.reached;
    await LEAVES["was deleted"]!(s, old);
    const successor = await s.create("a", NEW);
    const committing = gate();
    s.hooks.stored = async (key, text) => {
      if (key !== FILE || !text.includes(NEW)) return;
      delete s.hooks.stored;
      committing.arrive();
      await committing.opened;
    };
    const publishing = s.delivery.publish("pages", successor);
    await committing.reached;
    slow.open();
    expectOk(await late);
    committing.open();
    expectOk(await publishing);
    await s.settle();
    for (const file of EVERYWHERE) {
      expect(s.text(file), file).toContain(NEW);
      expect(s.text(file), file).not.toContain(OLD);
    }
  });

  it("never deletes the file a successor stored last, even before that successor has a status", async () => {
    const s = await setUp();
    const old = await s.create("a", OLD);
    await s.publish(old);
    const lost = gate();
    s.hooks.stored = async (key, text) => {
      if (key !== `${FILE}.gz` || !text.includes(OLD)) return;
      lost.arrive();
      await lost.opened;
    };
    const late = s.delivery.publish("pages", old);
    await lost.reached;
    await LEAVES["was deleted"]!(s, old);
    const successor = await s.create("a", NEW);
    const committing = gate();
    s.hooks.stored = async (key, text) => {
      if (key !== `${FILE}.gz` || !text.includes(NEW)) return;
      delete s.hooks.stored;
      committing.arrive();
      await committing.opened;
    };
    const publishing = s.delivery.publish("pages", successor);
    await committing.reached;
    lost.open();
    expectOk(await late);
    expect(s.text(FILE)).toContain(NEW);
    expect(s.text(`${FILE}.gz`)).toContain(NEW);
    committing.open();
    expectOk(await publishing);
    await s.settle();
    for (const file of EVERYWHERE) expect(s.text(file), file).toContain(NEW);
    expect(s.removed.filter((entry) => entry === `${FILE} ${NEW}`)).toEqual([]);
  });

  it("does not stay under a redirected successor that keeps its files, and never costs one its own files", async () => {
    for (const order of ["late last", "successor last"] as const) {
      const s = await setUp();
      const old = await s.create("a", OLD);
      const slow = hold(s, "put", OLD);
      const late = s.delivery.publish("pages", old);
      await slow.reached;
      await LEAVES["was deleted"]!(s, old);
      const successor = await s.create("a", NEW);
      await s.publish(successor);
      s.redirected.add(successor);
      await s.publish(successor);
      expect(s.text(FILE)).toContain(NEW);
      if (order === "successor last") {
        const own = s.files.get(FILE)!;
        const copy = s.files.get(`${FILE}.gz`)!;
        s.hooks.stored = async (key) => {
          if (key === FILE) s.files.set(FILE, own);
          if (key === `${FILE}.gz`) s.files.set(`${FILE}.gz`, copy);
        };
      }
      slow.open();
      expectOk(await late);
      const [status] = expectOk(await s.delivery.status("pages", successor));
      if (order === "late last") {
        expect([s.files.has(FILE), s.files.has(`${FILE}.gz`)]).toEqual([false, false]);
        expect(status).toMatchObject({ state: "withheld", withheld: { filesKept: false } });
        expect(s.warnings.filter(({ message }) => message.includes("so they are removed"))).toHaveLength(1);
      } else {
        expect(s.text(FILE)).toContain(NEW);
        expect(s.text(`${FILE}.gz`)).toContain(NEW);
        expect(status).toMatchObject({ state: "withheld", withheld: { filesKept: true } });
      }
    }
  });

  it("is repaired by the recovery pass when the process stopped between the upload and the status", async () => {
    for (const taken of ["nobody", "a page", "a redirected page"] as const) {
      const s = await setUp();
      const old = await s.create("a", OLD);
      const stopped = gate();
      s.hooks.stored = async (key, text) => {
        if (key !== `${FILE}.gz` || !text.includes(OLD)) return;
        stopped.arrive();
        await new Promise(() => {});
      };
      const uploading = hold(s, "put", OLD);
      void s.delivery.publish("pages", old);
      await uploading.reached;
      await LEAVES["was deleted"]!(s, old);
      const successor = taken === "nobody" ? null : await s.create("a", NEW);
      if (successor !== null) await s.publish(successor);
      if (successor !== null && taken === "a redirected page") {
        s.redirected.add(successor);
        await s.publish(successor);
      }
      uploading.open();
      await stopped.reached;
      expect(s.text(FILE)).toContain(OLD);
      s.clock.offset += 1000;
      const next = await s.start();
      expectOk(await next.resumeStale());
      for (let job = s.jobs.shift(); job !== undefined; job = s.jobs.shift()) expectOk(await next.republishOutput(job));
      expect(s.text(FILE).includes(OLD) || s.text(`${FILE}.gz`).includes(OLD), taken).toBe(false);
      expect(s.text(FILE).includes(NEW), taken).toBe(taken === "a page");
      expect(expectOk(await s.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(0);
    }
  });
});

describe("a page that is redirected after another page's output reached its path", () => {
  const nowhere = (s: Site): void => {
    for (const file of EVERYWHERE) expect(s.text(file), file).not.toContain(OLD);
  };

  it("does not keep the late render of a withdrawn page as its own file", async () => {
    const s = await setUp();
    const old = await s.create("a", OLD);
    await s.publish(old);
    const held = hold(s, "put", OLD);
    const late = s.delivery.publish("pages", old);
    await held.reached;
    await LEAVES["was deleted"]!(s, old);
    const successor = await s.create("a", NEW);
    await s.publish(successor);
    held.open();
    expectOk(await late);
    s.redirected.add(successor);
    await s.settle();
    nowhere(s);
    expect(s.files.has(FILE) || s.files.has(`${FILE}.gz`)).toBe(false);
    expect(expectOk(await s.delivery.status("pages", successor))[0]).toMatchObject({
      state: "withheld",
      withheld: { filesKept: false },
    });
  });

  it("does not keep the output of a page whose late render won its own status and then moved on", async () => {
    const s = await setUp();
    const old = await s.create("a", OLD);
    await s.publish(old);
    const held = hold(s, "put", OLD);
    const late = s.delivery.publish("pages", old);
    await held.reached;
    expectOk(await s.content.update("pages", old, { slug: "weg", text: "Umgezogen" }));
    const successor = await s.create("a", NEW);
    await s.publish(successor);
    held.open();
    expectOk(await late);
    s.redirected.add(successor);
    await s.publish(successor);
    expect(s.text(FILE)).toContain(OLD);
    await s.publish(old);
    await s.settle();
    nowhere(s);
    expect(s.text("site/weg/index.html")).toContain("Umgezogen");
  });

  it("does not keep it either when the process stopped right after the status of the page that took the path was written", async () => {
    const s = await setUp();
    const redirected = await s.create("a", NEW);
    await s.publish(redirected);
    s.redirected.add(redirected);
    await s.publish(redirected);
    expectOk(await s.content.update("pages", redirected, { slug: "frei" }));
    const guest = await s.create("a", OLD);
    const written = gate();
    const createOne = s.db.createOne.bind(s.db);
    s.db.createOne = async <T extends Document>(collection: string, data: NewDocument<T>) => {
      const created = await createOne<T>(collection, data);
      if (collection !== STATUS || Reflect.get(data, "docId") !== guest) return created;
      written.arrive();
      return new Promise(() => {});
    };
    void s.delivery.publish("pages", guest);
    await written.reached;
    s.db.createOne = createOne;
    const next = await s.start();
    expectOk(await next.resumeStale());
    expectOk(await s.content.remove("pages", guest));
    expectOk(await next.unpublish("pages", guest));
    expect(s.text(FILE) + s.text(`${FILE}.gz`)).not.toContain(OLD);
    expect(expectOk(await next.status("pages", redirected))[0]).toMatchObject({ withheld: { filesKept: false } });
  });

  it("keeps the files of the render before one that could not be stored", async () => {
    const s = await setUp();
    const page = await s.create("a", NEW);
    await s.publish(page);
    expectOk(await s.content.update("pages", page, { text: "Neuer Text" }));
    s.failPut.add(FILE);
    expect(expectOk(await s.delivery.publish("pages", page))[0]?.state).toBe("error");
    s.failPut.clear();
    s.redirected.add(page);
    await s.publish(page);
    expect(s.text(FILE)).toContain(NEW);
  });

  it("keeps the files of its own last render, also of one that failed halfway", async () => {
    const s = await setUp();
    const page = await s.create("a", NEW);
    await s.publish(page);
    expectOk(await s.content.update("pages", page, { text: `${NEW} neu` }));
    s.failPut.add(`${FILE}.gz`);
    expect(expectOk(await s.delivery.publish("pages", page))[0]?.state).toBe("error");
    s.failPut.clear();
    s.redirected.add(page);
    await s.publish(page);
    expect(s.text(FILE)).toContain(`${NEW} neu`);
    await s.publish(page);
    expect(s.text(FILE)).toContain(`${NEW} neu`);
    expect(expectOk(await s.delivery.status("pages", page))[0]).toMatchObject({
      state: "withheld",
      withheld: { filesKept: true },
    });
  });

  it("keeps the files of a status row without hashes, until another page is known to have written them", async () => {
    const legacy = async (s: Site, id: string): Promise<void> =>
      void expectOk(await s.db.updateMany(STATUS, { docId: id }, { writtenHashes: null }));
    const alone = await setUp();
    const page = await alone.create("a", NEW);
    await alone.publish(page);
    await legacy(alone, page);
    alone.redirected.add(page);
    await alone.publish(page);
    expect(alone.text(FILE)).toContain(NEW);
    const named = alone.warnings.filter(({ message }) =>
      message.includes("does not say whether its own render stored them"),
    );
    expect(named.map(({ data }) => data)).toEqual([
      { type: "pages", docId: page, locale: "", path: "/a", keys: [FILE, `${FILE}.gz`] },
    ]);
    await alone.publish(page);
    expect(
      alone.warnings.filter(({ message }) => message.includes("does not say whether its own render stored them")),
    ).toHaveLength(1);
    expectOk(await (await alone.start({ redirectedFiles: "remove" })).publish("pages", page));
    expect([alone.files.has(FILE), alone.files.has(`${FILE}.gz`)]).toEqual([false, false]);

    for (const how of ["late render", "guest"] as const) {
      const s = await setUp();
      const old = await s.create(how === "guest" ? "c" : "a", OLD);
      await s.publish(old);
      const held = hold(s, "put", OLD);
      const late = how === "guest" ? null : s.delivery.publish("pages", old);
      if (late !== null) {
        await held.reached;
        await LEAVES["was deleted"]!(s, old);
      }
      const successor = await s.create("a", NEW);
      if (how === "guest") held.open();
      await s.publish(successor);
      await legacy(s, successor);
      if (late === null) {
        expectOk(await s.content.update("pages", successor, { slug: "x" }));
        expectOk(await s.content.update("pages", old, { slug: "a" }));
        await s.publish(old);
        expectOk(await s.content.update("pages", old, { slug: "weg", text: "Umgezogen" }));
        expectOk(await s.content.update("pages", successor, { slug: "a" }));
        await s.publish(old);
      } else {
        held.open();
        expectOk(await late);
      }
      expect(s.text(FILE), how).toContain(OLD);
      s.redirected.add(successor);
      await s.settle();
      nowhere(s);
    }
  });
});

describe("a page that is redirected while its own render is still uploading", () => {
  const withdrawals = ["was deleted", "was set to draft and renamed"] as const;

  for (const withdrawn of withdrawals) {
    it(`leaves neither its page file nor the gzip copy behind once it ${withdrawn}`, async () => {
      const s = await setUp();
      const page = await s.create("a", NEW);
      await s.publish(page);
      expectOk(await s.content.update("pages", page, { text: OLD }));
      const held = hold(s, "put", OLD);
      const slow = s.delivery.publish("pages", page);
      await held.reached;
      s.redirected.add(page);
      await s.publish(page);
      held.open();
      expectOk(await slow);
      await s.work();
      expect([s.files.has(FILE), s.files.has(`${FILE}.gz`)]).toEqual([false, false]);
      expect(expectOk(await s.delivery.status("pages", page))[0]).toMatchObject({
        state: "withheld",
        withheld: { filesKept: false },
      });
      expect(s.warnings.filter(({ message }) => message.includes("a render of pages/"))).toEqual([]);
      await LEAVES[withdrawn]!(s, page);
      for (let pass = 0; pass < 2; pass++) {
        s.clock.offset += 301_000;
        expectOk(await s.delivery.resumeStale());
        await s.work();
      }
      expect([...s.files.keys()].filter((key) => key.includes("index.html"))).toEqual([]);
      expect(expectOk(await s.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(0);
    });
  }

  it("leaves no page file either when only the gzip copy was there to keep", async () => {
    const s = await setUp();
    const page = await s.create("a", NEW);
    await s.publish(page);
    const copy = s.files.get(`${FILE}.gz`)!;
    s.files.delete(FILE);
    expectOk(await s.content.update("pages", page, { text: OLD }));
    const held = hold(s, "put", OLD);
    const slow = s.delivery.publish("pages", page);
    await held.reached;
    s.files.set(`${FILE}.gz`, copy);
    s.redirected.add(page);
    await s.publish(page);
    held.open();
    expectOk(await slow);
    await s.work();
    await LEAVES["was deleted"]!(s, page);
    expect([...s.files.keys()].filter((key) => key.includes("index.html"))).toEqual([]);
  });
});

describe("a status row an earlier release wrote in between", () => {
  const saveOnEarlierRelease = async (s: Site, id: string, text: string): Promise<void> => {
    expectOk(await s.content.update("pages", id, { text }));
    const row = expectOk(await s.db.findOne<StatusRow>(STATUS, { docId: id }));
    expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: id }, { version: (row?.version ?? 0) + 1 }));
    const data = new TextEncoder().encode(`<main><h1>Titel</h1><p>${text}</p></main>`);
    s.files.set(FILE, data);
    s.files.set(`${FILE}.gz`, gzipSync(data));
  };

  it("does not count the page as another one's: the index files take its text and a redirect keeps its files", async () => {
    const s = await setUp();
    const page = await s.create("a", "Erste Fassung");
    await s.publish(page);
    await saveOnEarlierRelease(s, page, NEW);
    const next = await s.start();
    for (const run of ["exportIndexes", "exportLlmsFull", "exportSearchIndex"] as const) expectOk(await next[run]());
    for (const file of EVERYWHERE) expect(s.text(file), file).toContain(NEW);
    s.redirected.add(page);
    expectOk(await next.publish("pages", page));
    expect(s.text(FILE)).toContain(NEW);
    expect(expectOk(await next.status("pages", page))[0]).toMatchObject({ withheld: { filesKept: true } });
  });

  it("does not trust the old hashes again after a render that failed", async () => {
    for (const failing of ["renderer", "upload"] as const) {
      const s = await setUp();
      const page = await s.create("a", "Erste Fassung");
      await s.publish(page);
      await saveOnEarlierRelease(s, page, NEW);
      expectOk(await s.content.update("pages", page, { text: "Dritte Fassung" }));
      if (failing === "upload") s.failPut.add(FILE);
      else s.hooks.render = () => Promise.reject(new Error("renderer unavailable"));
      expect(expectOk(await s.delivery.publish("pages", page))[0]?.state).toBe("error");
      s.failPut.clear();
      delete s.hooks.render;
      s.redirected.add(page);
      await s.publish(page);
      expect(s.text(FILE), failing).toContain(NEW);
    }
  });

  it("still learns that another page wrote its file since", async () => {
    const s = await setUp();
    const old = await s.create("a", OLD);
    await s.publish(old);
    const held = hold(s, "put", OLD);
    const late = s.delivery.publish("pages", old);
    await held.reached;
    await LEAVES["was deleted"]!(s, old);
    const successor = await s.create("a", "Erste Fassung");
    await s.publish(successor);
    await saveOnEarlierRelease(s, successor, NEW);
    const raw = "User: arn:aws:iam::1234:user/site is not authorized to perform: s3:PutObject";
    expectOk(
      await s.db.updateMany<StatusRow>(
        STATUS,
        { docId: successor },
        { error: raw, staleToken: "t", staleAttempts: 1, staleError: raw },
      ),
    );
    held.open();
    expectOk(await late);
    expect(s.text(FILE)).toContain(OLD);
    expect(JSON.stringify(expectOk(await s.delivery.status("pages", successor)))).not.toContain("arn:");
    expect(expectOk(await s.delivery.status("pages", successor))[0]).toMatchObject({
      state: "live",
      sourceUpdatedAt: null,
    });
    s.redirected.add(successor);
    await s.settle();
    for (const file of EVERYWHERE) expect(s.text(file), file).not.toContain(OLD);
  });
});

describe("a page that was unpublished in two attempts", () => {
  it("still tells a page without hashes at its path that the file is not its own", async () => {
    const s = await setUp();
    const successor = await s.create("a", NEW);
    await s.publish(successor);
    expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: successor }, { writtenHashes: null }));
    expectOk(await s.content.update("pages", successor, { slug: "x" }));
    const guest = await s.create("a", OLD);
    await s.publish(guest);
    expectOk(await s.content.remove("pages", guest));
    const findMany = s.db.findMany.bind(s.db);
    let failing = true;
    s.db.findMany = findManyOf(async (collection, filter, options) => {
      if (!failing || collection !== STATUS || filter.path !== "/a") return findMany(collection, filter, options);
      failing = false;
      return err(failure("TRANSIENT", "database busy"));
    });
    expectErr(await s.delivery.unpublish("pages", guest), "TRANSIENT");
    s.db.findMany = findMany;
    expectOk(await s.delivery.unpublish("pages", guest));
    expectOk(await s.content.update("pages", successor, { slug: "a" }));
    s.redirected.add(successor);
    await s.settle();
    expect(s.text(FILE) + s.text(`${FILE}.gz`)).not.toContain(OLD);
  });
});

describe("a note of an upload the process did not finish", () => {
  async function killed(at: "after upload" | "after status") {
    const s = await setUp();
    const old = await s.create("a", OLD);
    const stopped = gate();
    const held = hold(s, "put", OLD);
    s.hooks.stored = async (key, text) => {
      if (at !== "after upload" || key !== `${FILE}.gz` || !text.includes(OLD)) return;
      stopped.arrive();
      await new Promise(() => {});
    };
    const deleteMany = s.db.deleteMany.bind(s.db);
    if (at === "after status") {
      s.db.deleteMany = async (collection, filter) => {
        if (!String(filter.id).startsWith("lost-render:")) return deleteMany(collection, filter);
        stopped.arrive();
        return new Promise(() => {});
      };
    }
    void s.delivery.publish("pages", old);
    await held.reached;
    s.clock.offset = 1000;
    return {
      s,
      old,
      stopped,
      resume: () => held.open(),
      restart: async () => {
        s.db.deleteMany = deleteMany;
        s.clock.offset = 2000;
        return s.start();
      },
    };
  }

  it("is settled by the first recovery pass after the start, and the index files hold no text of it before the page is rendered again", async () => {
    const { s, old, stopped, resume, restart } = await killed("after upload");
    await LEAVES["was deleted"]!(s, old);
    const successor = await s.create("a", NEW);
    await s.publish(successor);
    resume();
    await stopped.reached;
    expect(s.text(FILE)).toContain(OLD);
    const next = await restart();
    s.warnings.length = 0;
    for (const run of ["exportIndexes", "exportLlmsFull", "exportSearchIndex"] as const) expectOk(await next[run]());
    for (const file of EVERYWHERE.slice(2)) expect(s.text(file), file).not.toContain(OLD);
    const said = s.warnings.filter(({ message }) => message.includes("not what the last render of the page stored"));
    expect(
      new Set(said.map(({ message }) => (message.includes("llms-full.txt") ? "llms-full.txt" : "search index"))),
    ).toEqual(new Set(["llms-full.txt", "search index"]));
    for (const { data } of said)
      expect(data).toEqual({
        type: "pages",
        id: successor,
        locale: "",
        path: "/a",
        hint: "publish the page again, or run delivery.publishAll:pages",
      });
    s.jobs.length = 0;
    expectOk(await next.resumeStale());
    expect(s.jobs).toEqual([{ type: "pages", docId: successor, locale: "" }]);
    expectOk(await next.republishOutput(s.jobs[0]!));
    expect(s.text(FILE)).toContain(NEW);
  });

  it("has a page whose own upload was cut off rendered again, which brings it back into the index files", async () => {
    const s = await setUp();
    const page = await s.create("a", "Erste Fassung");
    await s.publish(page);
    expectOk(await s.content.update("pages", page, { text: OLD }));
    const stopped = gate();
    s.hooks.stored = async (key) => {
      if (key !== `${FILE}.gz`) return;
      stopped.arrive();
      await new Promise(() => {});
    };
    void s.delivery.publish("pages", page);
    await stopped.reached;
    delete s.hooks.stored;
    s.clock.offset = 2000;
    const next = await s.start();
    const exported = async (): Promise<string[]> => {
      for (const run of ["exportIndexes", "exportLlmsFull", "exportSearchIndex"] as const) expectOk(await next[run]());
      return EVERYWHERE.slice(2).filter((file) => s.text(file).includes(OLD));
    };
    expect(await exported()).toEqual([]);
    s.jobs.length = 0;
    expectOk(await next.resumeStale());
    expect(s.jobs).toEqual([{ type: "pages", docId: page, locale: "" }]);
    expect(s.warnings.filter(({ message }) => message.includes("a render of pages/"))).toEqual([]);
    expectOk(await next.republishOutput(s.jobs[0]!));
    expect(await exported()).toEqual(EVERYWHERE.slice(2));
  });

  it("finds an upload that lands only after the first recovery pass", async () => {
    for (const taken of [true, false]) {
      const s = await setUp();
      const old = await s.create("a", OLD);
      const held = hold(s, "put", OLD);
      void s.delivery.publish("pages", old);
      await held.reached;
      await LEAVES["was deleted"]!(s, old);
      const successor = taken ? await s.create("a", NEW) : null;
      if (successor !== null) await s.publish(successor);
      s.clock.offset = 2000;
      const next = await s.start();
      expectOk(await next.resumeStale());
      expect(s.jobs).toEqual([]);
      const data = new TextEncoder().encode(`<main><h1>Titel</h1><p>${OLD}</p></main>`);
      s.files.set(FILE, data);
      s.clock.offset += 301_000;
      expectOk(await next.resumeStale());
      for (let job = s.jobs.shift(); job !== undefined; job = s.jobs.shift()) expectOk(await next.republishOutput(job));
      expect(s.text(FILE)).not.toContain(OLD);
      expect(s.files.has(FILE)).toBe(taken);
      expect(expectOk(await s.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(0);
    }
  });

  it("is dropped without a warning or a render once claimTtlSeconds passed and no file holds what it names", async () => {
    const { s, old, stopped, resume, restart } = await killed("after status");
    resume();
    await stopped.reached;
    const next = await restart();
    expectOk(await next.unpublish("pages", old));
    expectOk(await s.content.remove("pages", old));
    const successor = await s.create("a", NEW);
    expectOk(await next.publish("pages", successor));
    s.jobs.length = 0;
    expectOk(await next.resumeStale());
    expect(expectOk(await s.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(1);
    s.clock.offset += 301_000;
    expectOk(await next.resumeStale());
    expect(s.jobs).toEqual([]);
    expect(s.warnings.filter(({ message }) => message.includes("a render of pages/"))).toEqual([]);
    expect(expectOk(await s.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(0);
  });

  it("costs no render when the page it names was stored completely", async () => {
    const { s, stopped, resume, restart } = await killed("after status");
    resume();
    await stopped.reached;
    s.jobs.length = 0;
    expectOk(await (await restart()).resumeStale());
    expect(s.jobs).toEqual([]);
    expect(s.text(FILE)).toContain(OLD);
  });
});

describe("a page that leaves a path another status row still names", () => {
  it("is in no index file afterwards, although an export kept its text for the page listed at the path", async () => {
    const s = await setUp();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++)
      ids.push(expectOk(await s.content.create("pages", { slug: `x${i}`, title: "Titel", status: "draft" })).id);
    const [listed = "", guest = ""] = ids.sort();
    const put = async (id: string, values: Record<string, unknown>): Promise<void> =>
      void expectOk(await s.content.update("pages", id, values));
    await put(listed, { slug: "a", text: NEW, status: "published" });
    await s.publish(listed);
    await put(listed, { slug: "b" });
    await put(guest, { slug: "a", text: OLD, status: "published" });
    await s.publish(guest);
    for (const run of ["exportSearchIndex", "exportLlmsFull"] as const) expectOk(await s.delivery[run]());
    for (const file of EVERYWHERE.slice(2)) expect(s.text(file), file).toContain(OLD);
    await LEAVES["was deleted"]!(s, guest);
    for (const run of ["exportSearchIndex", "exportLlmsFull"] as const) expectOk(await s.delivery[run]());
    for (const file of EVERYWHERE.slice(2)) expect(s.text(file), file).not.toContain(OLD);

    await put(listed, { slug: "a" });
    s.failPut.add(FILE);
    expect(expectOk(await s.delivery.publish("pages", listed))[0]?.state).toBe("error");
    s.failPut.clear();
    for (const run of ["exportSearchIndex", "exportLlmsFull"] as const) expectOk(await s.delivery[run]());
    for (const file of EVERYWHERE.slice(2)) expect(s.text(file), file).not.toContain(OLD);

    const uploading = gate();
    s.hooks.put = async (key) => {
      if (key !== FILE) return;
      delete s.hooks.put;
      uploading.arrive();
      await uploading.opened;
    };
    const publishing = s.delivery.publish("pages", listed);
    await uploading.reached;
    expect(s.text(FILE)).toContain(OLD);
    for (const run of ["exportSearchIndex", "exportLlmsFull"] as const) expectOk(await s.delivery[run]());
    for (const file of EVERYWHERE.slice(2)) expect(s.text(file), file).not.toContain(OLD);
    uploading.open();
    expectOk(await publishing);
    await s.settle();
    for (const file of EVERYWHERE) expect(s.text(file), file).toContain(NEW);
  });

  it("costs the page that already took over its path no second render", async () => {
    const s = await setUp();
    const moved = await s.create("a", OLD);
    await s.publish(moved);
    expectOk(await s.content.update("pages", moved, { slug: "b" }));
    const successor = await s.create("a", NEW);
    await s.publish(successor);
    await s.publish(moved);
    expect(s.jobs).toEqual([]);
    expect(s.text(FILE)).toContain(NEW);
    expect(s.text("site/b/index.html")).toContain(OLD);
  });

  it("has the other page rendered again, and its text is in no index file until then", async () => {
    const s = await setUp();
    const moved = await s.create("a", NEW);
    await s.publish(moved);
    expectOk(await s.content.update("pages", moved, { slug: "b" }));
    const guest = await s.create("a", OLD);
    await s.publish(guest);
    await LEAVES["was deleted"]!(s, guest);
    expect(s.jobs).toEqual([{ type: "pages", docId: moved, locale: "" }]);
    expectOk(await s.delivery.exportIndexes());
    expectOk(await s.delivery.exportSearchIndex());
    expectOk(await s.delivery.exportLlmsFull());
    for (const file of EVERYWHERE.slice(2)) expect(s.text(file), file).not.toContain(OLD);
    await s.settle();
    expect(s.files.has(FILE)).toBe(false);
    expect(s.text("site/b/index.html")).toContain(NEW);
  });
});
