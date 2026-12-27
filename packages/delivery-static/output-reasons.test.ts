import { afterEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { customFailure, err, failure, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { RenderAsset, Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { INDEXES_OUTCOME, STATE } from "./constants.ts";
import {
  createDeliveryStatic,
  OUTPUT_STALE,
  STATUS,
  type Delivery,
  type DeliveryError,
  type OutputTarget,
  type PublishStatus,
  type StatusRow,
} from "./impl.ts";
import { configSchema, DELIVERY_REASONS } from "./module.ts";

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: "text",
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};
const HOUR = 3_600_000;

const EXPORTS = [
  ["indexes", (delivery: Delivery) => delivery.exportIndexes()],
  ["llmsFull", (delivery: Delivery) => delivery.exportLlmsFull()],
  ["search", (delivery: Delivery) => delivery.exportSearchIndex()],
  ["data", (delivery: Delivery) => delivery.exportData()],
] as const;

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

type Answer = Awaited<ReturnType<Renderer["render"]>>;

const html = (assets: RenderAsset[] = []): Answer =>
  ok({ kind: "rendered", data: "<main><h1>Seite</h1></main>", contentType: "text/html", extension: "html", assets });
const named = (reason: string): Error =>
  Object.assign(new Error("s3://bucket-of-the-site refused"), { details: { reason } });

async function setUp(config: Record<string, unknown> = {}) {
  const clock = { at: 1_800_000_000_000 };
  const db = createFakePersistence();
  const content = await createContentDefault(model, db, () => clock.at);
  const stored = createFakeBlobstore();
  const jobs: OutputTarget[] = [];
  const events = {
    async emit(name: string, data: Record<string, unknown>) {
      if (name === OUTPUT_STALE)
        jobs.push({ type: String(data.type), docId: String(data.docId), locale: String(data.locale) });
    },
    on: () => () => {},
  };
  const start = async () => {
    const refuses: { write?: unknown; delete?: unknown } = {};
    const answers: {
      render: (format: string) => Promise<Answer>;
      read?: () => Promise<Result<never, DeliveryError>>;
      pathless: boolean;
      tooLarge: boolean;
    } = { render: async () => html(), pathless: false, tooLarge: false };
    const completeness: Completeness = {
      targets: () => ["pages.title"],
      gaps: () => ({ paths: [], total: 0 }),
      withoutEmptyTexts: (_target, value) => value,
      withoutUndeclared: (_target, value) =>
        answers.tooLarge ? { unread: { cause: "it is too large", fix: "shorten it" } } : { value },
      undeclared: () => ({ places: [], total: 0, unhidden: 0 }),
    };
    const blobs: Blobstore = {
      ...stored,
      put: async (...args) =>
        "write" in refuses
          ? err(storageFailure("blobstore: could not write the file", refuses.write))
          : stored.put(...args),
      remove: async (...args) =>
        "delete" in refuses
          ? err(storageFailure("blobstore: could not delete the file", refuses.delete))
          : stored.remove(...args),
    };
    const read: Content = {
      ...content,
      get: (...args) => (answers.read === undefined ? content.get(...args) : answers.read()),
    };
    const paths = createSiteDefault(content);
    const site: Site = { ...paths, pathOf: (...args) => (answers.pathless ? null : paths.pathOf(...args)) };
    const renderer: Renderer = { formats: () => ["html", "pdf"], render: ({ format }) => answers.render(format) };
    const parsed = configSchema.parse({
      movedFilesSeconds: 0,
      types: { pages: {} },
      prefix: "site/",
      siteUrl: "https://example.org",
      reservedPaths: ["/media"],
      robots: { policy: "allow" },
      llms: { full: true },
      search: { enabled: true },
      data: { collections: { pages: { liveWhen: { status: "published" }, fields: ["title"] } } },
      orphanScanSeconds: null,
      ...config,
      dependencies: { render: "events", renderTimeoutSeconds: 1, claimTtlSeconds: 60, maxAttempts: 9 },
    });
    const delivery = await createDeliveryStatic(
      parsed,
      { content: read, completeness, site, renderer, blobs, db, logger: silentLogger, events },
      () => clock.at,
    );
    instances.push(delivery);
    const status = async (id: string): Promise<PublishStatus | undefined> =>
      expectOk(await delivery.status("pages", id))[0];
    const listed = async () => expectOk(await delivery.readTypeStatus("pages")).failures.outputs;
    const publish = async (id: string): Promise<PublishStatus | undefined> =>
      expectOk(await delivery.publish("pages", id))[0];
    return { delivery, refuses, answers, status, listed, publish };
  };
  const create = async (slug = "a"): Promise<string> =>
    expectOk(await content.create("pages", { slug, title: slug, status: "published" })).id;
  const withdraw = async (id: string): Promise<void> =>
    void expectOk(await content.update("pages", id, { status: "draft" }));
  const target = (id: string): OutputTarget => ({ type: "pages", docId: id, locale: "" });
  return { db, content, clock, jobs, start, create, withdraw, target, ...(await start()) };
}

type Harness = Awaited<ReturnType<typeof setUp>>;

const STORAGE = Object.keys(DELIVERY_REASONS).filter((reason) => reason.startsWith("storage-"));

const RENDERS: Array<[reason: string, slug: string, breaks: (s: Harness) => void]> = [
  ...STORAGE.map((reason): [string, string, (s: Harness) => void] => [
    reason,
    "a",
    (s) => void (s.refuses.write = named(reason)),
  ]),
  ["render-timeout", "a", (s) => void (s.answers.render = () => new Promise(() => {}))],
  [
    "render-failed",
    "a",
    (s) => void (s.answers.render = async () => err(customFailure("RENDER_FAILED", 500, "a block failed"))),
  ],
  [
    "render-unavailable",
    "a",
    (s) => void (s.answers.render = async () => err(failure("TRANSIENT", "the page server answered 503"))),
  ],
  ["render-threw", "a", (s) => void (s.answers.render = () => Promise.reject(new TypeError("block is undefined")))],
  [
    "formats-disagree",
    "a",
    (s) =>
      void (s.answers.render = async (format) =>
        format === "pdf" ? ok({ kind: "withheld", reason: "gone" }) : html()),
  ],
  [
    "asset-reserved",
    "a",
    (s) =>
      void (s.answers.render = async () => html([{ path: "/media/x.js", data: "1", contentType: "text/javascript" }])),
  ],
  [
    "asset-invalid",
    "a",
    (s) =>
      void (s.answers.render = async () => html([{ path: "/../x.js", data: "1", contentType: "text/javascript" }])),
  ],
  ["reserved", "media", () => {}],
  ["no-path", "a", (s) => void (s.answers.pathless = true)],
  ["value-too-large", "a", (s) => void (s.answers.tooLarge = true)],
];

describe("the reason of a failed render", () => {
  it("is every one of the list once in this table, but for the wait that is no failure", () => {
    const failures = Object.keys(DELIVERY_REASONS).filter((reason) => reason !== "paths-replaced");
    expect(RENDERS.map(([reason]) => reason).sort()).toEqual(failures.sort());
  });

  it.each(RENDERS)("is %s", async (reason, slug, breaks) => {
    const s = await setUp({ formats: ["html", "pdf"] });
    breaks(s);
    const id = await s.create(slug);
    const failed = await s.publish(id);
    expect(failed).toMatchObject({ state: "error", error: expect.any(String) as unknown, reason });
    expect(await s.status(id)).toEqual(failed);
    if (reason === "no-path" || reason === "value-too-large") expect(failed).not.toHaveProperty("staleReason");
    else expect(failed).toMatchObject({ staleError: expect.any(String) as unknown, staleReason: reason });
    expect(await s.listed()).toMatchObject([{ docId: id, what: "render", error: failed?.error, reason }]);
  });

  it("is the one the renderer names, when the list has it for the storage or a render", async () => {
    const s = await setUp();
    const id = await s.create();
    s.answers.render = async () =>
      err(failure("TRANSIENT", "no answer within 30 s", { details: { reason: "render-timeout" } }));
    expect(await s.publish(id)).toMatchObject({ error: "no answer within 30 s", reason: "render-timeout" });
    s.answers.render = async () =>
      err(
        failure("TRANSIENT", "the page could not be read", {
          cause: storageFailure("persistence: could not read", named("storage-full")),
        }),
      );
    expect(await s.publish(id)).toMatchObject({ error: "the page could not be read", reason: "storage-full" });
    s.answers.render = async () =>
      err(customFailure("RENDER_FAILED", 500, "a block failed", { details: { reason: "block-7-of-/srv/site" } }));
    expect(await s.publish(id)).toMatchObject({
      error: "a block failed",
      reason: "render-failed",
      staleError: "a block failed",
      staleReason: "render-failed",
    });
  });

  it.each(["no-path", "value-too-large", "reserved", "asset-reserved", "asset-invalid", "formats-disagree"])(
    "is not %s because the renderer says so, which only the delivery can tell",
    async (reason) => {
      const s = await setUp();
      const id = await s.create();
      s.answers.render = async () =>
        err(customFailure("RENDER_FAILED", 500, "a block failed", { details: { reason } }));
      expect(await s.publish(id)).toMatchObject({ error: "a block failed", reason: "render-failed" });
      s.answers.render = async () => err(failure("TRANSIENT", "the page server answered 503", { details: { reason } }));
      expect(await s.publish(id)).toMatchObject({
        error: "the page server answered 503",
        reason: "render-unavailable",
      });
    },
  );

  it.each([
    [
      "passes on a failure of the storage whose cause is not known",
      failure("TRANSIENT", "the page could not be read", {
        cause: storageFailure("persistence: could not read", new Error("odd")),
      }),
    ],
    [
      "answers TRANSIENT without a chance for another attempt",
      customFailure("TRANSIENT", 503, "the page could not be read", { retryable: false }),
    ],
  ])("is left out when the renderer %s", async (_what, error) => {
    const s = await setUp();
    const id = await s.create();
    s.answers.render = async () => err(error);
    const failed = await s.publish(id);
    expect(failed).toMatchObject({
      state: "error",
      error: "the page could not be read",
      staleError: "the page could not be read",
    });
    for (const field of ["reason", "staleReason"]) expect(failed).not.toHaveProperty(field);
  });

  it("is that the renderer threw also when it does so before it returns a promise", async () => {
    const s = await setUp();
    const id = await s.create();
    s.answers.render = () => {
      throw new TypeError("block is undefined");
    };
    expect(await s.publish(id)).toMatchObject({ error: "block is undefined", reason: "render-threw" });
  });

  it("is that of the asset when the renderer gives one without a path", async () => {
    const s = await setUp();
    const id = await s.create();
    s.answers.render = async () =>
      html([boundaryCast<RenderAsset>({ data: "1", contentType: "text/javascript" }, "host")]);
    expect(await s.publish(id)).toMatchObject({ state: "error", reason: "asset-invalid" });
  });

  it.each<[string, Answer]>([
    ["no answer", boundaryCast<Answer>(undefined, "host")],
    ["an answer without a value", boundaryCast<Answer>({ ok: true }, "host")],
    ["an asset that is none", html([boundaryCast<RenderAsset>(null, "host")])],
  ])("is left out when the renderer gives %s, which is no error it threw", async (_what, answer) => {
    const s = await setUp();
    const id = await s.create();
    s.answers.render = async () => answer;
    const failed = await s.publish(id);
    expect(failed).toMatchObject({ state: "error", error: expect.any(String) as unknown });
    for (const field of ["reason", "staleReason"]) expect(failed).not.toHaveProperty(field);
  });

  it("is not read from the network error behind the answer of the renderer, which is none of the storage", async () => {
    const s = await setUp();
    const id = await s.create();
    s.answers.render = async () =>
      err(
        failure("TRANSIENT", "the page server did not answer", {
          cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
        }),
      );
    expect(await s.publish(id)).toMatchObject({ reason: "render-unavailable", staleReason: "render-unavailable" });
  });

  it("is left out when the store names no cause", async () => {
    const s = await setUp();
    const id = await s.create();
    s.refuses.write = new Error("odd");
    const failed = await s.publish(id);
    expect(failed).toMatchObject({ state: "error", error: expect.stringContaining("cause unknown") as unknown });
    for (const answer of [failed, await s.status(id), ...(await s.listed())]) {
      expect(answer).not.toHaveProperty("reason");
      expect(answer).not.toHaveProperty("staleReason");
    }
  });

  it("is not lent to the text beside it whose cause is not known", async () => {
    const s = await setUp();
    const id = await s.create();
    s.refuses.write = new Error("odd");
    await s.publish(id);
    s.answers.read = async () => err(storageFailure("persistence: could not read", named("storage-busy")));
    expectErr(await s.delivery.republishOutput(s.target(id)), "TRANSIENT");
    const status = await s.status(id);
    expect(status).toMatchObject({
      error: expect.stringContaining("cause unknown") as unknown,
      staleReason: "storage-busy",
    });
    expect(status).not.toHaveProperty("reason");
  });

  it("goes with the text it stands beside, and with it when the render succeeds", async () => {
    const s = await setUp();
    const id = await s.create();
    s.refuses.write = named("storage-full");
    expect(await s.publish(id)).toMatchObject({ reason: "storage-full", staleReason: "storage-full" });
    s.answers.read = async () => err(storageFailure("persistence: could not read", named("storage-busy")));
    expectErr(await s.delivery.republishOutput(s.target(id)), "TRANSIENT");
    expect(await s.status(id)).toMatchObject({
      error: expect.stringContaining("no space left") as unknown,
      reason: "storage-full",
      staleError: expect.stringContaining("storage busy") as unknown,
      staleReason: "storage-busy",
    });
    expect(await s.listed()).toMatchObject([
      { error: expect.stringContaining("storage busy") as unknown, reason: "storage-busy" },
    ]);
    s.answers.read = () => Promise.reject(new Error("odd"));
    expectErr(await s.delivery.republishOutput(s.target(id)), "TRANSIENT");
    const thrown = await s.status(id);
    expect(thrown).toMatchObject({ reason: "storage-full", staleError: expect.stringContaining("odd") as unknown });
    expect(thrown).not.toHaveProperty("staleReason");
    expect((await s.listed())[0]).not.toHaveProperty("reason");
    expectOk(await s.delivery.markAll("pages"));
    const waiting = await s.status(id);
    expect(waiting).toMatchObject({ reason: "storage-full", staleError: null });
    expect(waiting).not.toHaveProperty("staleReason");
    delete s.answers.read;
    delete s.refuses.write;
    const live = await s.publish(id);
    expect(live).toMatchObject({ state: "live", error: null, staleError: null });
    expect(live).not.toHaveProperty("reason");
    expect(live).not.toHaveProperty("staleReason");
  });

  it("of the last attempt is gone with its text once the output is marked again", async () => {
    const s = await setUp();
    const id = await s.create();
    s.refuses.write = named("storage-full");
    await s.publish(id);
    expectOk(await s.delivery.markAll("pages"));
    const waiting = await s.status(id);
    expect(waiting).toMatchObject({ reason: "storage-full", staleError: null });
    expect(waiting).not.toHaveProperty("staleReason");
    expect(await s.listed()).toMatchObject([{ error: waiting?.error, reason: "storage-full" }]);
  });

  it("is that of the storage when the document cannot be read because of it, also when the read throws", async () => {
    const s = await setUp();
    const id = await s.create();
    await s.publish(id);
    expectOk(await s.delivery.markAll("pages"));
    s.answers.read = () => Promise.reject(Object.assign(new Error("disk"), { code: "ENOSPC" }));
    expectErr(await s.delivery.republishOutput(s.target(id)), "TRANSIENT");
    expect(await s.status(id)).toMatchObject({ staleReason: "storage-full" });
  });
});

describe("the reason of a file that is not deleted", () => {
  it.each(STORAGE)("is %s, also for a page that is only moved", async (reason) => {
    const s = await setUp();
    const [gone, moved] = [await s.create("a"), await s.create("b")];
    for (const id of [gone, moved]) await s.publish(id);
    s.refuses.delete = named(reason);
    await s.withdraw(gone);
    expectOk(await s.content.update("pages", moved, { slug: "c" }));
    expect(await s.publish(gone)).toMatchObject({
      state: "error",
      path: "/a",
      error: expect.any(String) as unknown,
      reason,
    });
    await s.publish(moved);
    expect(await s.status(moved)).toMatchObject({ state: "live", path: "/c", reason, staleReason: reason });
    expect(await s.listed()).toHaveLength(2);
    for (const output of await s.listed())
      expect(output).toMatchObject({ what: "removal", error: expect.any(String) as unknown, reason });
  });

  it("follows the last attempt, and is left out when that names no cause", async () => {
    const s = await setUp();
    const id = await s.create();
    await s.publish(id);
    s.refuses.delete = named("storage-access-denied");
    await s.withdraw(id);
    await s.publish(id);
    expect(await s.status(id)).toMatchObject({ reason: "storage-access-denied", staleReason: "storage-access-denied" });
    for (const [cause, reason] of [
      [named("storage-unreachable"), "storage-unreachable"],
      [new Error("odd"), undefined],
    ] as const) {
      s.refuses.delete = cause;
      s.clock.at += HOUR;
      expectOk(await s.delivery.resumeStale());
      for (const answer of [await s.status(id), (await s.listed())[0]]) {
        expect(answer).toMatchObject({ error: expect.any(String) as unknown });
        if (reason === undefined) expect(answer).not.toHaveProperty("reason");
        else expect(answer).toHaveProperty("reason", reason);
      }
      if (reason === undefined) expect(await s.status(id)).not.toHaveProperty("staleReason");
      else expect(await s.status(id)).toHaveProperty("staleReason", reason);
    }
  });
});

describe("the reason of a failed export", () => {
  it.each(EXPORTS.flatMap(([name, run]) => STORAGE.map((reason) => [name, reason, run] as const)))(
    "of %s is %s",
    async (name, reason, run) => {
      const s = await setUp();
      await s.publish(await s.create());
      s.refuses.write = named(reason);
      expectErr(await run(s.delivery), "TRANSIENT");
      expect(expectOk(await s.delivery.readStaleStatus()).exports[name]).toMatchObject({
        error: expect.any(String) as unknown,
        reason,
      });
    },
  );

  it.each(EXPORTS)("of %s is left out when the store names no cause", async (name, run) => {
    const s = await setUp();
    await s.publish(await s.create());
    s.refuses.write = new Error("odd");
    expectErr(await run(s.delivery), "TRANSIENT");
    const outcome = expectOk(await s.delivery.readStaleStatus()).exports[name];
    expect(outcome).toMatchObject({ error: expect.any(String) as unknown });
    expect(outcome).not.toHaveProperty("reason");
  });
});

describe("a row another release wrote", () => {
  const failed = async () => {
    const s = await setUp();
    const id = await s.create();
    s.refuses.write = named("storage-full");
    await s.publish(id);
    return { ...s, id };
  };

  it("has no reason when it was stored before there was one", async () => {
    const s = await failed();
    expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: s.id }, { errorReason: null, staleReason: null }));
    const [status, output] = [await s.status(s.id), (await s.listed())[0]];
    expect(status).toMatchObject({ error: expect.stringContaining("no space left") as unknown });
    for (const answer of [status, output])
      for (const field of ["reason", "staleReason"]) expect(answer).not.toHaveProperty(field);
  });

  it("does not show the reason of the text an earlier release replaced", async () => {
    const s = await failed();
    const row = expectOk(await s.db.findOne<StatusRow>(STATUS, { docId: s.id }));
    expectOk(
      await s.db.updateMany<StatusRow>(
        STATUS,
        { docId: s.id },
        { version: (row?.version ?? 0) + 1, error: "no public path", staleError: "arn:aws:s3:::bucket" },
      ),
    );
    const [status, output] = [await s.status(s.id), (await s.listed())[0]];
    expect(status).toMatchObject({
      error: "no public path",
      staleError: expect.stringContaining("an earlier release") as unknown,
    });
    for (const answer of [status, output])
      for (const field of ["reason", "staleReason"]) expect(answer).not.toHaveProperty(field);
    s.answers.read = async () => err(failure("TRANSIENT", "the database did not answer"));
    expectErr(await s.delivery.republishOutput(s.target(s.id)), "TRANSIENT");
    const adopted = await s.status(s.id);
    expect(adopted).toMatchObject({ error: "no public path", staleError: "the database did not answer" });
    for (const field of ["reason", "staleReason"]) expect(adopted).not.toHaveProperty(field);
  });

  it("does not show a reason the list does not have", async () => {
    const s = await failed();
    expectOk(
      await s.db.updateMany<StatusRow>(
        STATUS,
        { docId: s.id },
        { errorReason: "of-a-later-release", staleReason: "of-a-later-release" },
      ),
    );
    expectOk(
      await s.db.createOne(STATE, {
        id: INDEXES_OUTCOME,
        value: JSON.stringify({
          at: 1,
          startedAt: 1,
          entries: 0,
          error: "the export failed",
          reason: "of-a-later-release",
          skipped: false,
        }),
        seq: null,
        updatedAt: 1,
      }),
    );
    for (const answer of [
      await s.status(s.id),
      (await s.listed())[0],
      expectOk(await s.delivery.readStaleStatus()).exports.indexes,
    ]) {
      expect(answer).toMatchObject({ error: expect.any(String) as unknown });
      for (const field of ["reason", "staleReason"]) expect(answer).not.toHaveProperty(field);
    }
  });
});

describe("two processes on one database", () => {
  function gate() {
    let arrive = (): void => {};
    let open = (): void => {};
    const reached = new Promise<void>((resolve) => (arrive = resolve));
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { reached, opened, arrive: () => arrive(), open: () => open() };
  }

  it("answer the same reason, and a render that lost its claim leaves none beside the text of the other", async () => {
    const s = await setUp();
    const id = await s.create();
    await s.publish(id);
    expectOk(await s.delivery.markAll("pages"));
    const held = gate();
    s.answers.render = async () => {
      held.arrive();
      await held.opened;
      return err(customFailure("RENDER_FAILED", 500, "a block failed"));
    };
    const late = s.delivery.republishOutput(s.target(id));
    await held.reached;
    const other = await s.start();
    other.refuses.write = named("storage-full");
    expectErr(await other.delivery.republishOutput(s.target(id)), "TRANSIENT");
    expect(await other.status(id)).not.toHaveProperty("reason");
    s.clock.at += HOUR;
    expectOk(await other.delivery.resumeStale());
    expectErr(await other.delivery.republishOutput(s.target(id)), "TRANSIENT");
    const full = { error: expect.stringContaining("no space left") as unknown, reason: "storage-full" };
    for (const process of [s, other])
      expect(await process.status(id)).toMatchObject({ ...full, staleReason: "storage-full" });
    held.open();
    expectErr(await late, "TRANSIENT");
    for (const process of [s, other]) {
      const status = await process.status(id);
      expect(status).toMatchObject({ ...full, stale: true, staleError: null });
      expect(status).not.toHaveProperty("staleReason");
      expect(await process.listed()).toMatchObject([full]);
    }
  });

  it("a render that failed without reaching the row replaces the text of the last attempt together with its reason", async () => {
    const s = await setUp();
    const id = await s.create();
    await s.publish(id);
    expectOk(await s.delivery.markAll("pages"));
    const held = gate();
    s.answers.read = async () => {
      held.arrive();
      await held.opened;
      return err(failure("TRANSIENT", "the database did not answer"));
    };
    const late = s.delivery.republishOutput(s.target(id));
    await held.reached;
    const other = await s.start();
    other.refuses.write = named("storage-full");
    s.clock.at += HOUR;
    expectOk(await other.delivery.resumeStale());
    expectErr(await other.delivery.republishOutput(s.target(id)), "TRANSIENT");
    held.open();
    expectErr(await late, "TRANSIENT");
    for (const process of [s, other]) {
      const status = await process.status(id);
      expect(status).toMatchObject({ reason: "storage-full", staleError: "the database did not answer" });
      expect(status).not.toHaveProperty("staleReason");
    }
  });
});
