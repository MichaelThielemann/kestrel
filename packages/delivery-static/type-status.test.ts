import { afterEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { customFailure, err, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { INDEXES_OUTCOME, STATE } from "./constants.ts";
import { createDeliveryStatic, STATUS, type Delivery, type StatusRow } from "./impl.ts";
import { errorsOf } from "./leftfiles.ts";
import deliveryModule, { configSchema } from "./module.ts";

const MINUTE = 60_000;
const ARN =
  "User: arn:aws:iam::1234:user/site is not authorized to perform: s3:PutObject on resource: arn:aws:s3:::bucket/site/a/index.html";

const page: ContentModel["types"][string]["fields"] = {
  slug: { type: "slug", required: true },
  title: "text",
  status: { type: "enum", options: ["draft", "published"] },
};
const modelOf = (types: string[], locales: string[]): ContentModel => ({
  ...(locales[0] === undefined ? {} : { locales, defaultLocale: locales[0] }),
  types: Object.fromEntries(
    types.map((type) => [
      type,
      { kind: "multi", fields: page, ...(locales.length === 0 ? {} : { localized: ["title", "status"] }) },
    ]),
  ),
});

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

interface Options {
  db?: Persistence;
  files?: Map<string, Uint8Array>;
  model?: string[];
  locales?: string[];
  types?: string[];
  redirectedFiles?: "keep" | "remove";
}

const clock = { at: 1_800_000_000_000 };

async function setUp({
  db = createFakePersistence(),
  files = new Map<string, Uint8Array>(),
  model = ["pages", "posts", "notes"],
  locales = [],
  types = ["pages", "posts"],
  redirectedFiles = "keep",
}: Options = {}) {
  const content = await createContentDefault(modelOf(model, locales), db, () => clock.at);
  const store = { silent: false, refuses: false };
  const source = { fails: false };
  const blobs: Blobstore = {
    async put(key, data) {
      files.set(key, data);
      return ok();
    },
    get: async (key) => ok(files.get(key) ?? null),
    async remove(key) {
      if (store.silent) await new Promise(() => {});
      if (store.refuses && files.has(key))
        throw Object.assign(new Error(ARN), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } });
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  const broken = new Map<string, string>();
  const redirected = new Set<string>();
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path }) {
      const reason = broken.get(path);
      if (reason !== undefined) return err(customFailure("RENDER_FAILED", 500, reason));
      if (redirected.has(path)) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      return ok({ kind: "rendered", data: "<main></main>", contentType: "text/html", extension: "html" });
    },
  };
  const errors: Array<{ message: string; data: unknown }> = [];
  const logger: Logger = {
    step() {},
    info() {},
    warn() {},
    error: (message, data) => void errors.push({ message, data }),
  };
  const config = configSchema.parse({
    types: Object.fromEntries(types.map((type) => [type, {}])),
    prefix: "site/",
    redirectedFiles,
    dependencies: { render: "events", maxAttempts: 2, backoffSeconds: [60] },
    orphanScanSeconds: null,
  });
  const delivery = await createDeliveryStatic(
    config,
    {
      content: {
        ...content,
        get: (...args) => (source.fails ? Promise.reject(new Error("the database is locked")) : content.get(...args)),
      },
      site: createSiteDefault(content),
      renderer,
      blobs,
      db,
      logger,
      events: { emit: async () => {}, on: () => () => {} },
    },
    () => clock.at,
  );
  instances.push(delivery);
  const publish = async (type: string, slug: string): Promise<string> => {
    clock.at += 1000;
    const { id } = expectOk(await content.create(type, { slug, title: slug, status: "published" }));
    expectOk(await delivery.publish(type, id));
    return id;
  };
  return {
    db,
    content,
    delivery,
    store,
    source,
    broken,
    redirected,
    errors,
    publish,
    remove: async (type: string, id: string) => {
      expectOk(await content.remove(type, id));
      return delivery.unpublish(type, id);
    },
    fail: (type: string, slug: string, reason = "a block failed"): Promise<string> => {
      broken.set(`/${slug}`, reason);
      return publish(type, slug);
    },
    recover: async (): Promise<void> => {
      clock.at += 10 * MINUTE;
      expectOk(await delivery.resumeStale());
    },
    numbers: async () => expectOk(await delivery.readStaleStatus()),
    of: async (type: string) => expectOk(await delivery.readTypeStatus(type)),
    again: (more: Options) => setUp({ db, files, model, locales, types, redirectedFiles, ...more }),
  };
}

describe("the status of a type", () => {
  it("names the failures and the withheld pages of that type alone", async () => {
    const s = await setUp();
    const failed = { pages: await s.fail("pages", "a"), posts: await s.fail("posts", "b") };
    s.redirected.add("/c").add("/d");
    const moved = { pages: await s.publish("pages", "c"), posts: await s.publish("posts", "d") };
    for (const [type, path, target] of [
      ["pages", "/a", "/c"],
      ["posts", "/b", "/d"],
    ] as const) {
      expect(await s.of(type)).toEqual({
        failures: {
          total: 1,
          outputs: [
            {
              type,
              docId: failed[type],
              locale: "",
              path: null,
              failedPath: path,
              what: "render",
              error: "a block failed",
              reason: "render-failed",
              since: expect.any(Number) as unknown,
              attemptsLeft: 1,
            },
          ],
        },
        withheld: {
          redirected: 1,
          gone: 0,
          outputs: [
            {
              type,
              docId: moved[type],
              locale: "",
              path: target,
              reason: "redirected",
              target: "/ziel",
              filesKept: false,
            },
          ],
        },
        withoutText: { total: 0, outputs: [] },
      });
      expect(path).not.toBe(target);
    }
    expect(await s.numbers()).toMatchObject({ failures: { total: 2 }, withheld: { redirected: 2 } });
  });

  it("keeps an entry in its list however many newer ones another type has", async () => {
    const s = await setUp();
    const early = await s.fail("pages", "early");
    for (let n = 0; n < 21; n++) await s.fail("posts", `post-${n}`);
    expect((await s.of("pages")).failures).toMatchObject({ total: 1, outputs: [{ docId: early }] });
    const posts = (await s.of("posts")).failures;
    expect([posts.total, posts.outputs.length]).toEqual([21, 20]);
    expect((await s.numbers()).failures.total).toBe(22);
  });

  it("gives an error as the publish status has it, with every line up to 1000 characters", async () => {
    const line = (n: number) => `Block "quote" (position ${n}) failed to render`;
    const parts = (count: number) => Array.from({ length: count }, (_, n) => line(n + 1));
    const s = await setUp();
    const errorOf = async (reason: string): Promise<[string | undefined, string | null | undefined]> => {
      const id = await s.fail("pages", `page-${clock.at}`, reason);
      return [
        (await s.of("pages")).failures.outputs[0]?.error,
        expectOk(await s.delivery.status("pages", id))[0]?.error,
      ];
    };
    const [ten, status] = await errorOf(parts(10).join("\n"));
    expect(ten).toBe(parts(10).join("\n"));
    expect(status).toBe(ten);
    const kept = parts(100).filter((_, n) => parts(n + 1).join("\n").length <= 1000);
    expect((await errorOf(parts(100).join("\n")))[0]).toBe([...kept, `${100 - kept.length} more`].join("\n"));
    expect((await errorOf("x".repeat(1000)))[0]).toBe("x".repeat(1000));
    expect((await errorOf("x".repeat(1001)))[0]).toBe(`${"x".repeat(1000)}…`);
    expect((await errorOf(`${"x".repeat(1001)}\n${line(1)}`))[0]).toBe(`${"x".repeat(1000)}…\n1 more`);
  });

  it("is empty for a type without pages, and lists the page that stays online after its type left the delivery", async () => {
    const s = await setUp();
    expect(await s.of("notes")).toEqual({
      failures: { total: 0, outputs: [] },
      withheld: { redirected: 0, gone: 0, outputs: [] },
      withoutText: { total: 0, outputs: [] },
    });
    const id = await s.publish("posts", "a");
    await s.recover();
    const next = await s.again({ types: ["pages"] });
    next.store.refuses = true;
    await next.recover();
    expect(await next.numbers()).toMatchObject({ failures: { total: 0 }, removals: 1 });
    await next.recover();
    expect((await next.of("posts")).failures).toMatchObject({
      total: 1,
      outputs: [{ type: "posts", docId: id, path: "/a", what: "removal" }],
    });
    expect(await next.numbers()).toMatchObject({ failures: { total: 1, withoutType: 0 }, removals: 1 });
  });

  it("is refused at boot for a type the content model does not have", async () => {
    const s = await setUp();
    const step = (type: string) => deliveryModule.steps?.(s.delivery).readTypeStatus(type);
    expect(() => step("post")).toThrow('delivery.readTypeStatus:post: the content model has no type "post"');
    expect(() => step("notes")).not.toThrow();
  });
});

describe("the overview of all types", () => {
  it("names no entry and no address of one, whatever failed", async () => {
    const s = await setUp();
    const ids = [await s.fail("pages", "failing-page"), await s.publish("posts", "refused-page")];
    s.redirected.add("/redirected-page");
    ids.push(await s.publish("posts", "redirected-page"));
    s.store.refuses = true;
    await s.remove("posts", ids[1] ?? "");
    await s.recover();
    const numbers = await s.numbers();
    expect(numbers).toMatchObject({ failures: { total: 2 }, withheld: { redirected: 1 }, removals: 1 });
    for (const name of [...ids, "failing-page", "refused-page", "redirected-page"])
      expect(JSON.stringify(numbers)).not.toContain(name);
  });

  it("counts on its own what belongs to a type the content model no longer has, and the log names it", async () => {
    const s = await setUp();
    const id = await s.publish("posts", "a");
    await s.recover();
    s.store.refuses = true;
    await s.remove("posts", id);
    const next = await s.again({ model: ["pages"], types: ["pages"] });
    next.store.refuses = true;
    await next.fail("pages", "b");
    for (let pass = 0; pass < 3; pass++) await next.recover();
    expect(await next.numbers()).toMatchObject({ failures: { total: 2, withoutType: 1 }, removals: 1 });
    expect(next.delivery.hasType("posts")).toBe(false);
    await expect(next.delivery.readTypeStatus("posts")).rejects.toThrow('the content model has no type "posts"');
    const last = next.errors.at(-1);
    expect(last?.message).toContain("still online");
    expect(last?.data).toMatchObject({ count: 1, outputs: [{ type: "posts", docId: id, locale: "", path: "/a" }] });
  });

  it("counts a deletion the store has not answered as one that is still to do, until the file is gone", async () => {
    const s = await setUp();
    const id = await s.publish("pages", "a");
    expect((await s.numbers()).removals).toBe(0);
    s.store.silent = true;
    expectOk(await s.content.remove("pages", id));
    void s.delivery.unpublish("pages", id);
    await expect.poll(async () => (await s.numbers()).removals).toBe(1);
    expect((await s.numbers()).failures.total).toBe(0);
    const next = await s.again({});
    await next.recover();
    expect(await next.numbers()).toMatchObject({ removals: 0, failures: { total: 0 } });
  });

  it("counts a deleted entry whose address an earlier release left on its row", async () => {
    const s = await setUp();
    const id = await s.publish("pages", "a");
    expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: id }, { state: "deleted" }));
    expect((await s.numbers()).removals).toBe(1);
  });

  it.each([
    ["type", {}, { types: ["pages"] }, ["site/stays/index.html"], ["site/leaves/index.html"]],
    [
      "language",
      { locales: ["de", "en"], types: ["pages"] },
      { locales: ["de"] },
      ["site/stays/index.html"],
      ["site/en/stays/index.html"],
    ],
  ])(
    "counts the files of a %s that left the delivery, while a page that waits for its render holds them back",
    async (_what, before, after, stay, leave) => {
      const files = new Map<string, Uint8Array>();
      const online = () => [...files.keys()].filter((key) => key.endsWith("index.html")).sort();
      const s = await setUp({ files, ...before });
      const docId = await s.publish("pages", "stays");
      if ("types" in after) await s.publish("posts", "leaves");
      await s.recover();
      expect(online()).toEqual([...stay, ...leave].sort());
      expect((await s.numbers()).removals).toBe(0);
      const next = await s.again(after);
      expectOk(await next.delivery.markAll("pages"));
      await next.recover();
      expect(await next.numbers()).toMatchObject({ removals: 1, failures: { total: 0 } });
      expect(online()).toEqual([...stay, ...leave].sort());
      expectOk(await next.delivery.republishOutput({ type: "pages", docId, locale: "locales" in after ? "de" : "" }));
      for (let pass = 0; pass < 2; pass++) await next.recover();
      expect(await next.numbers()).toMatchObject({ stale: 0, removals: 0 });
      expect(online()).toEqual(stay);
    },
  );

  it.each([
    ["keep", 1],
    ["remove", 0],
  ] as const)(
    "counts a redirected page of a type that left the delivery only while its files are there: %s",
    async (redirectedFiles, removals) => {
      const s = await setUp({ redirectedFiles });
      await s.publish("pages", "stays");
      const id = await s.publish("posts", "leaves");
      s.redirected.add("/leaves");
      expectOk(await s.delivery.publish("posts", id));
      expect(await s.numbers()).toMatchObject({ removals: 0, withheld: { redirected: 1 } });
      const next = await s.again({ types: ["pages"] });
      expectOk(await next.delivery.markAll("pages"));
      await next.recover();
      expect(await next.numbers()).toMatchObject({ removals, withheld: { redirected: 0 } });
    },
  );
});

function watched() {
  const db = createFakePersistence();
  const shown: string[] = [];
  const look = async (call: string): Promise<void> => {
    for (const row of expectOk(await db.findMany<StatusRow>(STATUS, {})).items)
      if (JSON.stringify(errorsOf(row)).includes("arn:")) shown.push(call);
  };
  const updateMany: Persistence["updateMany"] = async (collection, filter, patch) => {
    const updated = await db.updateMany(collection, filter, patch);
    if (collection === STATUS) await look(JSON.stringify(patch));
    return updated;
  };
  return { db: { ...db, updateMany }, shown };
}

describe("a page that used up its attempts and fails again for another reason", () => {
  it.each<[string, number, (s: Awaited<ReturnType<typeof setUp>>, id: string) => Promise<unknown>]>([
    ["saved", 2, (s, id) => s.delivery.publish("pages", id)],
    ["rendered again by hand", 3, (s, id) => s.delivery.republishOutput({ type: "pages", docId: id, locale: "" })],
  ])("names the last reason everywhere and stays given up when it is %s", async (_what, staleAttempts, again) => {
    const s = await setUp();
    const id = await s.publish("pages", "a");
    s.broken.set("/a", "the quote block failed");
    expectOk(await s.delivery.publish("pages", id));
    await s.delivery.republishOutput({ type: "pages", docId: id, locale: "" });
    const given = { state: "error", path: "/a", staleFailed: true };
    expect(expectOk(await s.delivery.status("pages", id))).toMatchObject([
      { ...given, error: "the quote block failed", staleError: "the quote block failed" },
    ]);
    const marked = expectOk(await s.db.findOne<StatusRow>(STATUS, { docId: id }));
    s.broken.set("/a", "the hero block failed");
    await again(s, id);
    const reason = { error: "the hero block failed", staleError: "the hero block failed" };
    expect(expectOk(await s.db.findOne<StatusRow>(STATUS, { docId: id }))).toMatchObject({
      ...reason,
      state: "error",
      staleToken: marked?.staleToken,
      staleAt: marked?.staleAt,
      staleAttempts,
    });
    expect(expectOk(await s.delivery.status("pages", id))).toMatchObject([{ ...given, ...reason }]);
    expect((await s.of("pages")).failures).toMatchObject({
      total: 1,
      outputs: [{ error: "the hero block failed", attemptsLeft: 0 }],
    });
  });
});

describe("an error an earlier release stored", () => {
  const earlier = async (fields: Partial<StatusRow>, db = createFakePersistence()) => {
    const s = await setUp({ db });
    const id = await s.publish("pages", "a");
    expectOk(
      await s.db.updateMany<StatusRow>(
        STATUS,
        { docId: id },
        {
          state: "error",
          version: 7,
          staleToken: "t",
          staleAt: clock.at,
          staleRetryAt: clock.at,
          staleAttempts: 2,
          ...fields,
        },
      ),
    );
    return { ...s, id };
  };

  it("is not shown, because it can name the keys and accounts of the store", async () => {
    for (const sourceRowVersion of [null, 1]) {
      const s = await earlier({ error: ARN, staleError: ARN, sourceRowVersion });
      const answers = [await s.of("pages"), expectOk(await s.delivery.status("pages", s.id)), await s.numbers()];
      expect(JSON.stringify(answers)).not.toMatch(/arn:|bucket|index\.html/);
      const text = "the render failed: cause unknown, because an earlier release recorded it";
      expect(answers[0]).toMatchObject({
        failures: { total: 1, outputs: [{ path: "/a", error: text, attemptsLeft: 0 }] },
      });
      expect(answers[1]).toMatchObject([{ error: text, staleError: text }]);
    }
  });

  it("gives way to the cause once the render is repeated", async () => {
    const s = await earlier({ error: ARN, staleError: ARN, sourceRowVersion: null });
    s.broken.set("/a", "a block failed");
    expect(expectOk(await s.delivery.retryStale())).toEqual({ retried: 1 });
    expect((await s.delivery.republishOutput({ type: "pages", docId: s.id, locale: "" })).ok).toBe(false);
    expect((await s.of("pages")).failures).toMatchObject({ total: 1, outputs: [{ error: "a block failed" }] });
  });

  it("gives way to the cause when the render could not even start", async () => {
    const s = await earlier({ state: "live", error: ARN, staleAttempts: 1, sourceRowVersion: null });
    s.source.fails = true;
    expect((await s.delivery.republishOutput({ type: "pages", docId: s.id, locale: "" })).ok).toBe(false);
    const answers = [await s.of("pages"), expectOk(await s.delivery.status("pages", s.id))];
    expect(answers).toMatchObject([
      { failures: { outputs: [{ error: expect.stringContaining("the database is locked") as unknown }] } },
      [{ error: "the render failed: cause unknown, because an earlier release recorded it" }],
    ]);
    expect(JSON.stringify(answers)).not.toContain("arn:");
  });

  it.each([1, 2])(
    "gives way to the cause when the page is saved and its render fails, after %i of 2 attempts",
    async (staleAttempts) => {
      const s = await earlier({ state: "live", error: null, staleError: ARN, staleAttempts, sourceRowVersion: null });
      s.broken.set("/a", "a block failed");
      const saved = expectOk(await s.delivery.publish("pages", s.id));
      const shown = [
        {
          state: "error",
          path: "/a",
          error: "a block failed",
          staleError: "a block failed",
          staleFailed: staleAttempts === 2,
        },
      ];
      expect(saved).toMatchObject(shown);
      expect(expectOk(await s.delivery.status("pages", s.id))).toMatchObject(shown);
      expect((await s.of("pages")).failures).toMatchObject({
        total: 1,
        outputs: [{ error: "a block failed", attemptsLeft: 2 - staleAttempts }],
      });
      expect(expectOk(await s.db.findOne<StatusRow>(STATUS, { docId: s.id }))).toMatchObject({
        error: "a block failed",
        staleError: "a block failed",
        staleToken: "t",
        staleAttempts,
      });
    },
  );

  const WAYS: Record<string, (s: Awaited<ReturnType<typeof earlier>>) => Promise<unknown>> = {
    "a save whose render fails": (s) => {
      s.broken.set("/a", "a block failed");
      return s.delivery.publish("pages", s.id);
    },
    "a save whose render succeeds": (s) => s.delivery.publish("pages", s.id),
    "a save that finds the page redirected": (s) => {
      s.redirected.add("/a");
      return s.delivery.publish("pages", s.id);
    },
    "a save that takes the page offline": async (s) => {
      expectOk(await s.content.update("pages", s.id, { status: "draft" }));
      return s.delivery.publish("pages", s.id);
    },
    "a save that moves the page while the store refuses to delete": async (s) => {
      s.store.refuses = true;
      expectOk(await s.content.update("pages", s.id, { slug: "b" }));
      return s.delivery.publish("pages", s.id);
    },
    "a repeated render that fails": async (s) => {
      s.broken.set("/a", "a block failed");
      return s.delivery.republishOutput({ type: "pages", docId: s.id, locale: "" });
    },
    "a repeated render that succeeds": (s) => s.delivery.republishOutput({ type: "pages", docId: s.id, locale: "" }),
    "a repeated render that cannot start": (s) => {
      s.source.fails = true;
      return s.delivery.republishOutput({ type: "pages", docId: s.id, locale: "" });
    },
    "new attempts for every failed page": (s) => s.delivery.retryStale(),
    "a mark for every page": (s) => s.delivery.markAll("pages"),
    "a delete the store refuses": async (s) => {
      s.store.refuses = true;
      await s.remove("pages", s.id);
      return s.recover();
    },
    "the end of the delivery of its type": async (s) => {
      const next = await s.again({ types: ["posts"] });
      next.store.refuses = true;
      return next.recover();
    },
    "the delete of another page whose file lies at its address": async (s) => {
      const other = await s.publish("pages", "other");
      expectOk(
        await s.db.updateMany<StatusRow>(
          STATUS,
          { docId: s.id },
          { path: "/other", writtenKeys: { html: "site/other/index.html" }, writtenHashes: null },
        ),
      );
      return s.remove("pages", other);
    },
  };

  it.each(Object.keys(WAYS))("is at no moment taken for one of this release: %s", async (way) => {
    for (const staleAttempts of [1, 2]) {
      const { db, shown } = watched();
      const s = await earlier({ error: ARN, staleError: ARN, staleAttempts, sourceRowVersion: null }, db);
      const answer = await WAYS[way]!(s);
      expect(shown).toEqual([]);
      expect(JSON.stringify([answer, await s.delivery.status("pages", s.id), await s.of("pages")])).not.toContain(
        "arn:",
      );
    }
  });

  it("is not shown for an export either", async () => {
    const s = await setUp();
    expectOk(
      await s.db.createOne(STATE, {
        id: INDEXES_OUTCOME,
        value: JSON.stringify({ at: 1, entries: 0, error: ARN, skipped: false }),
        seq: null,
        updatedAt: 1,
      }),
    );
    expect((await s.numbers()).exports.indexes).toEqual({
      at: 1,
      entries: 0,
      error: "the export failed: cause unknown, because an earlier release recorded it",
      skipped: false,
    });
  });

  it("stays when it says that the page has no address, which no attempt repeats", async () => {
    const s = await earlier({ error: "no public path", path: null, staleToken: null, staleError: null });
    expect((await s.of("pages")).failures.outputs).toMatchObject([{ error: "no public path" }]);
  });

  it("is told apart from the timeout of the first render of an output that was only marked", async () => {
    const s = await setUp();
    expectOk(await s.content.create("pages", { slug: "a", title: "a", status: "published" }));
    expectOk(await s.delivery.markAll("pages"));
    expectOk(
      await s.db.updateMany<StatusRow>(
        STATUS,
        { type: "pages" },
        { staleAttempts: 1, staleError: "rendering took longer than 60 seconds" },
      ),
    );
    expect((await s.of("pages")).failures.outputs).toMatchObject([{ error: "rendering took longer than 60 seconds" }]);
  });
});
