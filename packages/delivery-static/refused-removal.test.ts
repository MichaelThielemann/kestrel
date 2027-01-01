import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { customFailure, err, failure, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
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
  type PublishStatus,
  type StatusRow,
} from "./impl.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published", "expired"], localized: true },
      },
    },
  },
};

const FILE = "site/a/index.html";
const COPY = `${FILE}.gz`;
const MINUTE = 60_000;

function gate() {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open: () => open() };
}

type Refusal = (key: string) => Promise<Result<void, BlobstoreError>>;

const accessDenied = (key: string): Error =>
  Object.assign(
    new Error(`User is not authorized to perform s3:DeleteObject on arn:aws:s3:::bucket-of-the-site/${key}`),
    { name: "AccessDenied", $fault: "client", $metadata: { httpStatusCode: 403, attempts: 1 } },
  );

const REFUSALS: Record<string, Refusal> = {
  "throws AccessDenied": (key) => Promise.reject(accessDenied(key)),
  "answers TRANSIENT": async (key) =>
    err(
      failure("TRANSIENT", `blobstore/s3: remove "bucket-of-the-site/${key}" failed`, {
        cause: Object.assign(new Error("slow"), { name: "SlowDown" }),
      }),
    ),
  "answers with a reason": async (key) =>
    err(
      storageFailure("blobstore/s3: could not remove the file", accessDenied(key), { call: `DeleteObject "${key}"` }),
    ),
  "throws a timeout": (key) =>
    Promise.reject(
      Object.assign(new Error(`socket timed out for bucket-of-the-site/${key}`), { name: "TimeoutError" }),
    ),
};

const denied: Refusal = REFUSALS["throws AccessDenied"]!;
const REASONS: Record<string, string> = {
  "throws AccessDenied": "access denied",
  "answers TRANSIENT": "storage busy",
  "answers with a reason": "access denied",
  "throws a timeout": "storage unreachable",
};

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

async function setUp(config: Record<string, unknown> = {}) {
  const db = createFakePersistence();
  const clock = { at: 1_800_000_000_000 };
  const content = await createContentDefault(model, db, () => clock.at, { trashRetentionDays: 30 });
  const files = new Map<string, string>();
  const refused = new Map<string, Refusal>();
  const tried: string[] = [];
  const unwritable = new Set<string>();
  const unreadable = new Set<string>();
  const hooks: { put?: (key: string) => Promise<void>; remove?: (key: string) => Promise<void> } = {};
  const blobs: Blobstore = {
    async put(key, data) {
      if (unwritable.has(key)) throw accessDenied(key);
      files.set(key, new TextDecoder().decode(key.endsWith(".gz") ? gunzipSync(data) : data));
      await hooks.put?.(key);
      return ok();
    },
    async get(key) {
      if (unreadable.has(key)) throw accessDenied(key);
      const found = files.get(key);
      if (found === undefined) return ok(null);
      return ok(key.endsWith(".gz") ? gzipSync(found) : new TextEncoder().encode(found));
    },
    async remove(key) {
      tried.push(key);
      await hooks.remove?.(key);
      const refuse = refused.get(key);
      if (refuse !== undefined) return refuse(key);
      files.delete(key);
      return ok();
    },
    move: () => Promise.reject(new Error("n/a")),
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, text]) => ({ key, size: text.length }))),
  };
  const answers = { redirected: false, broken: false, error: "a block failed" };
  const renders: string[] = [];
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path, document }) {
      renders.push(path);
      if (answers.broken) return err(customFailure("RENDER_FAILED", 500, answers.error));
      if (answers.redirected) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      return ok({
        kind: "rendered",
        data: `<main><h1>${String(document.title)}</h1></main>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
  const jobs: OutputTarget[] = [];
  const events = {
    async emit(name: string, data: Record<string, unknown>) {
      if (name === OUTPUT_STALE)
        jobs.push({ type: String(data.type), docId: String(data.docId), locale: String(data.locale) });
    },
    on: () => () => {},
  };
  const errors: Array<{ message: string; data: unknown }> = [];
  const warnings: Array<{ message: string; data: unknown }> = [];
  const logger: Logger = {
    step() {},
    info() {},
    warn: (message, data) => void warnings.push({ message, data }),
    error: (message, data) => void errors.push({ message, data }),
  };
  const start = async (more: Record<string, unknown> = {}): Promise<Delivery> => {
    const parsed = configSchema.parse({
      movedFilesSeconds: 0,
      types: { pages: {} },
      prefix: "site/",
      robots: { policy: "allow" },
      dependencies: { render: "events" },
      orphanScanSeconds: null,
      ...config,
      ...more,
    });
    const delivery = await createDeliveryStatic(
      parsed,
      { content, site: createSiteDefault(content), renderer, blobs, db, logger, events },
      () => clock.at,
    );
    instances.push(delivery);
    return delivery;
  };
  let delivery = await start();
  const kept = new Map<string, Document>();
  const create = async (slug: string): Promise<string> => {
    const { id } = expectOk(await content.create("pages", { slug, title: `Titel ${slug}`, status: "published" }));
    const stored = expectOk(await db.findOne("pages", { id }));
    if (stored !== null) kept.set(id, stored);
    return id;
  };
  const publish = async (id: string): Promise<PublishStatus[]> => expectOk(await delivery.publish("pages", id));
  const status = async (id: string, locale = "de"): Promise<PublishStatus | undefined> =>
    expectOk(await delivery.status("pages", id)).find((entry) => entry.locale === locale);
  const row = async (id: string, locale = "de"): Promise<StatusRow | null> =>
    expectOk(await db.findOne<StatusRow>(STATUS, { type: "pages", docId: id, locale }));
  const recover = async (after = 0): Promise<number> => {
    clock.at += after;
    expectOk(await delivery.resumeStale());
    let failed = 0;
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) {
      const run = await delivery.republishOutput(job);
      if (!run.ok) failed += 1;
    }
    return failed;
  };
  const restart = async (more: Record<string, unknown> = {}): Promise<void> => {
    await delivery.close();
    clock.at += 1000;
    delivery = await start(more);
  };
  return {
    db,
    content,
    files,
    refused,
    unwritable,
    unreadable,
    tried,
    hooks,
    answers,
    kept,
    renders,
    jobs,
    errors,
    warnings,
    clock,
    create,
    publish,
    status,
    row,
    recover,
    restart,
    now: () => delivery,
  };
}

type Site = Awaited<ReturnType<typeof setUp>>;

const WITHDRAWALS: Record<string, (s: Site, id: string) => Promise<void>> = {
  "is withdrawn": async (s, id) => {
    expectOk(await s.content.update("pages", id, { status: "draft" }));
    await s.publish(id);
  },
  "is withdrawn when its publication ends": async (s, id) => {
    expectOk(await s.content.update("pages", id, { status: "expired" }));
    await s.publish(id);
  },
  "goes to the trash": async (s, id) => {
    expectOk(await s.content.trash!.trash("pages", id, { id: null, name: null }));
    expectOk(await s.content.remove("pages", id));
    expectOk(await s.now().unpublish("pages", id));
  },
  "is deleted": async (s, id) => {
    expectOk(await s.content.remove("pages", id));
    expectOk(await s.now().unpublish("pages", id));
  },
};

const failing = { state: "error", path: "/a", stale: true, staleFailed: false };

function expectReadable(text: string | null | undefined): void {
  expect(text).toMatch(/could not be deleted/);
  expect(text).not.toMatch(/site\/|index\.html|bucket|arn:/);
}

describe("the text of a refused deletion", () => {
  it.each(Object.keys(REFUSALS))(
    "names the storage reason and leaves the key and the fix to the log, when the store %s",
    async (name) => {
      const s = await setUp();
      const id = await s.create("a");
      await s.publish(id);
      s.refused.set(FILE, REFUSALS[name]!);
      await WITHDRAWALS["is withdrawn"]!(s, id);
      expect((await s.status(id))?.error).toBe(
        `the withdrawn page could not be deleted from the storage and is still online: ${REASONS[name]}; the deletion is repeated, the server log names the fix`,
      );
      expect(s.errors).toMatchObject([
        {
          data: {
            reason: expect.stringMatching(/^storage-/) as unknown,
            hint: expect.any(String) as unknown,
            cause: expect.stringContaining(FILE) as unknown,
          },
        },
      ]);
    },
  );

  it("says so when the store gives no cause, and the log has its error", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, (key) => Promise.reject(new Error(`cannot delete ${key}`)));
    await WITHDRAWALS["is withdrawn"]!(s, id);
    expect((await s.status(id))?.error).toBe(
      "the withdrawn page could not be deleted from the storage and is still online: cause unknown; the deletion is repeated, the server log has the error",
    );
    expect(s.errors).toMatchObject([{ data: { cause: expect.stringContaining(`cannot delete ${FILE}`) as unknown } }]);
  });
});

describe("a page whose file the store refuses to delete", () => {
  for (const [how, withdraw] of Object.entries(WITHDRAWALS)) {
    for (const [name, refusal] of Object.entries(REFUSALS)) {
      it(`shows the error when it ${how} and the store ${name}, and is offline once the store allows it`, async () => {
        const s = await setUp();
        const id = await s.create("a");
        await s.publish(id);
        s.refused.set(FILE, refusal);
        await withdraw(s, id);
        expect(s.files.has(FILE)).toBe(true);
        const seen = await s.status(id);
        expect(seen).toMatchObject(failing);
        expect(seen?.staleSince).toBe(s.clock.at);
        expect(seen?.staleError).toBe(seen?.error);
        expectReadable(seen?.error);
        expect(s.errors).toHaveLength(1);
        expect(JSON.stringify(s.errors[0]?.data)).toContain("site/a/index.html");

        s.refused.clear();
        expect(await s.recover(10 * MINUTE)).toBe(0);
        expect(s.files.has(FILE)).toBe(false);
        const after = await s.status(id);
        if (after !== undefined)
          expect(after).toMatchObject({ state: "draft", path: null, error: null, stale: false, staleError: null });
      });
    }
  }
});

describe("what a refused deletion leaves alone", () => {
  it("is the page itself, when the file at its earlier address stays: it is live, and its status names the error", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    expectOk(await s.content.update("pages", id, { slug: "b" }));
    await s.publish(id);
    const seen = await s.status(id);
    expect(seen).toMatchObject({ state: "live", path: "/b", stale: true, staleFailed: false });
    expect(seen?.error).toMatch(/earlier file/);
    expectReadable(seen?.error);
    const rendered = s.renders.length;
    expect(await s.recover(2 * MINUTE)).toBe(1);
    expect(s.renders).toHaveLength(rendered);
    s.refused.clear();
    expect(await s.recover(10 * MINUTE)).toBe(0);
    expect(s.renders).toHaveLength(rendered);
    expect([...s.files.keys()].filter((key) => key.endsWith("index.html"))).toEqual(["site/b/index.html"]);
    expect(await s.status(id)).toMatchObject({ state: "live", path: "/b", error: null, stale: false });
  });

  it("is every other language, when one of several is taken away", async () => {
    const s = await setUp();
    const id = await s.create("a");
    expectOk(
      await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }),
    );
    await s.publish(id);
    s.refused.set("site/en/a/index.html", denied);
    expectOk(await s.content.removeTranslation("pages", id, "en"));
    await s.publish(id);
    expect(await s.status(id, "en")).toMatchObject({ ...failing, path: "/en/a" });
    expect(await s.status(id, "de")).toMatchObject({ state: "live", path: "/a", error: null, stale: false });
    s.refused.clear();
    await s.recover(10 * MINUTE);
    expect(s.files.has("site/en/a/index.html")).toBe(false);
    expect(await s.status(id, "en")).toMatchObject({ state: "draft", path: null, error: null, stale: false });
  });

  it.each([
    [COPY, FILE],
    [FILE, COPY],
  ])("is no other file: %s stays, %s goes", async (stays, goes) => {
    const s = await setUp({ precompress: true });
    const id = await s.create("a");
    const other = await s.create("other");
    await s.publish(id);
    await s.publish(other);
    s.refused.set(stays, denied);
    for (const page of [id, other]) await WITHDRAWALS["is withdrawn"]!(s, page);
    expect([s.files.has(stays), s.files.has(goes), s.files.has("site/other/index.html")]).toEqual([true, false, false]);
    expect(await s.status(id)).toMatchObject(failing);
    expect(await s.status(other)).toMatchObject({ state: "draft", error: null, stale: false });
    s.refused.clear();
    await s.recover(10 * MINUTE);
    expect(s.files.has(stays)).toBe(false);
    expect(await s.status(id)).toMatchObject({ state: "draft", error: null, stale: false });
  });

  it("is the rest of an unpublish: every language is tried, and the run goes on to the index files", async () => {
    const s = await setUp();
    const id = await s.create("a");
    expectOk(
      await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }),
    );
    await s.publish(id);
    s.refused.set(FILE, denied);
    expectOk(await s.content.remove("pages", id));
    expect(expectOk(await s.now().unpublish("pages", id))).toBe(2);
    expect([s.files.has(FILE), s.files.has("site/en/a/index.html")]).toEqual([true, false]);
    expect(s.errors).toHaveLength(1);
    expectOk(await s.now().exportIndexes());
    expect(s.files.get("site/llms.txt")).not.toContain("/a");
  });
});

describe("a store that says a file to delete is not there", () => {
  it("has done what was asked", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, async (key) => err(failure("NOT_FOUND", `${key} not found`)));
    await WITHDRAWALS["is withdrawn"]!(s, id);
    expect(await s.status(id)).toMatchObject({ state: "draft", path: null, error: null, stale: false });
    expect(s.errors).toEqual([]);
  });
});

describe("the attempts to delete a file the store refuses", () => {
  for (const how of ["is withdrawn", "is deleted"]) {
    it(`end after maxAttempts when a page ${how}, apart from one per recovery pass, and start again on request`, async () => {
      const s = await setUp({ dependencies: { render: "events", maxAttempts: 3, backoffSeconds: [60] } });
      const id = await s.create("a");
      await s.publish(id);
      s.refused.set(FILE, denied);
      await WITHDRAWALS[how]!(s, id);
      expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ stale: 1, failed: 0 });
      await s.recover(6 * MINUTE);
      expect(await s.status(id)).toMatchObject({ ...failing, staleFailed: false });
      await s.recover(6 * MINUTE);
      expect(await s.status(id)).toMatchObject({ ...failing, staleFailed: true });
      expect(s.tried.filter((key) => key === FILE)).toHaveLength(3);
      expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ stale: 0, failed: 1 });

      const tried = s.tried.length;
      const logged = s.errors.length;
      for (let pass = 0; pass < 3; pass++) expect(await s.recover(10 * MINUTE)).toBe(0);
      expect(s.tried).toHaveLength(tried + 3);
      expect(s.errors).toHaveLength(logged + 3);
      expect(await s.status(id)).toMatchObject({ ...failing, staleFailed: true });

      expect(expectOk(await s.now().retryStale())).toEqual({ retried: 1 });
      expect(await s.status(id)).toMatchObject({ ...failing, staleFailed: false });
      s.refused.clear();
      for (let job = s.jobs.shift(); job !== undefined; job = s.jobs.shift())
        expectOk(await s.now().republishOutput(job));
      expect(s.files.has(FILE)).toBe(false);
      expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ stale: 0, failed: 0 });
    });
  }

  it("are made by the background loop, which stops after the last one", async () => {
    for (const how of ["is withdrawn", "is deleted"]) {
      const s = await setUp({
        dependencies: { render: "background", maxAttempts: 4, backoffSeconds: [0] },
        llms: { full: false },
      });
      const id = await s.create("a");
      await s.publish(id);
      s.refused.set(FILE, denied);
      await WITHDRAWALS[how]!(s, id);
      if (how === "is deleted") for (let pass = 0; pass < 3; pass++) await s.recover(6 * MINUTE);
      await vi.waitFor(async () => expect(await s.status(id)).toMatchObject({ ...failing, staleFailed: true }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(s.tried.filter((key) => key === FILE)).toHaveLength(4);
      s.refused.clear();
      expectOk(await s.now().retryStale());
      await vi.waitFor(() => expect(s.files.has(FILE)).toBe(false));
    }
  });

  it("never leave a deleted output due for a render, which a 6.x process would repeat without end", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    await WITHDRAWALS["is deleted"]!(s, id);
    for (let pass = 0; pass < 6; pass++) {
      expect(await s.row(id)).toMatchObject({ state: "deleted", staleRetryAt: null });
      await s.recover(10 * MINUTE);
    }
    expectOk(await s.now().retryStale());
    expect(await s.row(id)).toMatchObject({ state: "deleted", staleRetryAt: null, staleAttempts: 0 });
  });

  it("go on after a restart, also when the process stopped before the store answered", async () => {
    for (const stops of ["after the refusal", "during the deletion"]) {
      const s = await setUp();
      const id = await s.create("a");
      await s.publish(id);
      if (stops === "after the refusal") {
        s.refused.set(FILE, denied);
        await WITHDRAWALS["is withdrawn"]!(s, id);
      } else {
        const reached = new Promise<void>((resolve) => {
          s.hooks.remove = async (key) => {
            if (key !== FILE) return;
            resolve();
            await new Promise(() => {});
          };
        });
        expectOk(await s.content.update("pages", id, { status: "draft" }));
        void s.now().publish("pages", id);
        await reached;
        expect(await s.status(id)).toMatchObject({ state: "live", path: "/a", error: null, stale: true });
        delete s.hooks.remove;
        s.refused.set(FILE, denied);
      }
      await s.restart();
      if (stops === "after the refusal") expect(await s.status(id)).toMatchObject(failing);
      await s.recover(MINUTE);
      expect(await s.status(id), stops).toMatchObject(failing);
      s.refused.clear();
      await s.recover(10 * MINUTE);
      expect(s.files.has(FILE)).toBe(false);
      expect(await s.status(id)).toMatchObject({ state: "draft", path: null, error: null, stale: false });
    }
  });

  it("do not stop a recovery pass, and cover a type or language that is no longer delivered", async () => {
    const s = await setUp();
    const id = await s.create("a");
    expectOk(
      await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }),
    );
    await s.publish(id);
    expectOk(await s.now().resumeStale());
    s.refused.set(FILE, denied);
    await WITHDRAWALS["is withdrawn"]!(s, id);
    expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: id, locale: "en" }, { state: "deleted" }));
    s.refused.set("site/en/a/index.html", denied);
    await s.recover(10 * MINUTE);
    expect(await s.status(id, "en")).toMatchObject({ ...failing, path: "/en/a" });
    s.refused.clear();
    await s.recover(10 * MINUTE);
    expect([...s.files.keys()].filter((key) => key.endsWith("index.html"))).toEqual([]);
    expect(await s.row(id, "en")).toBeNull();
  });
});

describe("a page that is published again while its file still waits to be deleted", () => {
  const back: Record<string, (s: Site, id: string) => Promise<void>> = {
    "is withdrawn": async (s, id) =>
      void expectOk(await s.content.update("pages", id, { status: "published", title: "Wieder da" })),
    "goes to the trash": async (s, id) => {
      expectOk(await s.db.createOne("pages", s.kept.get(id)!));
      expectOk(await s.content.update("pages", id, { status: "published", title: "Wieder da" }));
    },
  };

  for (const [how, restore] of Object.entries(back)) {
    it(`keeps its new file after it ${how}`, async () => {
      const s = await setUp();
      const id = await s.create("a");
      await s.publish(id);
      s.refused.set(FILE, denied);
      await WITHDRAWALS[how]!(s, id);
      await restore(s, id);
      await s.publish(id);
      expect(await s.status(id)).toMatchObject({ state: "live", path: "/a", error: null, stale: false });
      s.refused.clear();
      for (let pass = 0; pass < 3; pass++) await s.recover(10 * MINUTE);
      expect(s.files.get(FILE)).toContain("Wieder da");
      expect(await s.status(id)).toMatchObject({ state: "live", path: "/a", error: null, stale: false });
    });

    for (const order of ["before the new file is stored", "after the new file is stored"]) {
      it(`gets its file back when a retry deletes it at that moment, after it ${how}: the retry began ${order}`, async () => {
        const s = await setUp();
        const id = await s.create("a");
        await s.publish(id);
        s.refused.set(FILE, denied);
        await WITHDRAWALS[how]!(s, id);
        s.refused.clear();
        await restore(s, id);
        let retry: Promise<unknown> = Promise.resolve();
        const deleting = gate();
        const mayDelete = gate();
        s.hooks.remove = async (key) => {
          if (key !== FILE) return;
          delete s.hooks.remove;
          deleting.open();
          await mayDelete.opened;
        };
        s.clock.at += 10 * MINUTE;
        if (order === "before the new file is stored") {
          retry = s.now().resumeStale();
          await deleting.opened;
          s.hooks.put = async (key) => {
            if (key !== FILE) return;
            delete s.hooks.put;
            mayDelete.open();
            await retry;
          };
        } else {
          s.hooks.put = async (key) => {
            if (key !== FILE) return;
            delete s.hooks.put;
            s.clock.at += 10 * MINUTE;
            retry = s.now().resumeStale();
            await deleting.opened;
          };
        }
        await s.publish(id);
        mayDelete.open();
        await retry;
        for (let pass = 0; pass < 3; pass++) await s.recover(10 * MINUTE);
        expect(s.files.get(FILE)).toContain("Wieder da");
        expect(await s.status(id)).toMatchObject({ state: "live", path: "/a", error: null, stale: false });
      });
    }
  }

  it("is delivered although a render that began before the publication ends first and deletes the file", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    await WITHDRAWALS["is withdrawn"]!(s, id);
    s.refused.clear();
    expectOk(await s.now().markAll("pages"));
    const updateMany = s.db.updateMany.bind(s.db);
    const decided = gate();
    const goOn = gate();
    s.db.updateMany = async (collection, filter, patch) => {
      if (collection === STATUS && patch.state === "draft") {
        s.db.updateMany = updateMany;
        decided.open();
        await goOn.opened;
      }
      return updateMany(collection, filter, patch);
    };
    const job = s.jobs.find(({ docId, locale }) => docId === id && locale === "de")!;
    s.jobs.length = 0;
    const early = s.now().republishOutput(job);
    await decided.opened;
    expectOk(await s.content.update("pages", id, { status: "published", title: "Wieder da" }));
    s.hooks.put = async (key) => {
      if (key !== FILE) return;
      delete s.hooks.put;
      goOn.open();
      await early;
    };
    await s.publish(id);
    expectOk(await early);
    for (let next = s.jobs.shift(); next !== undefined; next = s.jobs.shift())
      expectOk(await s.now().republishOutput(next));
    expect(s.files.get(FILE)).toContain("Wieder da");
    expect(await s.status(id)).toMatchObject({ state: "live", path: "/a", error: null, stale: false });
  });

  it("leaves the address to another page that took it over", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    await WITHDRAWALS["is deleted"]!(s, id);
    const successor = await s.create("a");
    expectOk(await s.content.update("pages", successor, { title: "Nachfolger" }));
    await s.publish(successor);
    s.refused.clear();
    for (let pass = 0; pass < 2; pass++) await s.recover(10 * MINUTE);
    expect(s.files.get(FILE)).toContain("Nachfolger");
    expect(await s.row(id)).toBeNull();
  });
});

describe("a refused deletion beside another state of the page", () => {
  it("shows on a redirected page, whose file is still stored", async () => {
    const s = await setUp({ redirectedFiles: "remove" });
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    s.answers.redirected = true;
    await s.publish(id);
    const seen = await s.status(id);
    expect(seen).toMatchObject({ state: "withheld", withheld: { reason: "redirected", filesKept: true }, stale: true });
    expectReadable(seen?.error);
    s.refused.clear();
    await s.recover(10 * MINUTE);
    expect(s.files.has(FILE)).toBe(false);
    expect(await s.status(id)).toMatchObject({
      state: "withheld",
      withheld: { filesKept: false },
      error: null,
      stale: false,
    });
  });

  it("does not hide a failed render, and the failed render does not end the deletion", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    expectOk(await s.content.update("pages", id, { slug: "b" }));
    await s.publish(id);
    s.answers.broken = true;
    await s.publish(id);
    expect(await s.status(id)).toMatchObject({
      state: "error",
      path: "/b",
      error: "a block failed",
      stale: true,
      staleError: "a block failed",
    });
    s.refused.clear();
    await s.recover(10 * MINUTE);
    expect(s.files.has(FILE)).toBe(false);
    expect(await s.status(id)).toMatchObject({ state: "error", path: "/b", error: "a block failed", stale: true });
    s.answers.broken = false;
    for (let pass = 0; pass < 3; pass++) await s.recover(30 * MINUTE);
    expect(await s.status(id)).toMatchObject({ state: "live", path: "/b", error: null, stale: false });
  });

  it("shows when the file is that of a render that ended after the page was withdrawn", async () => {
    for (const how of ["is withdrawn", "is deleted", "is deleted and its row swept"]) {
      const s = await setUp();
      const id = await s.create("a");
      await s.publish(id);
      const stored = gate();
      const goOn = gate();
      s.hooks.put = async (key) => {
        if (key !== FILE) return;
        delete s.hooks.put;
        stored.open();
        await goOn.opened;
        s.files.set(FILE, "<main><h1>Titel a</h1></main>");
      };
      const late = s.now().publish("pages", id);
      await stored.opened;
      await WITHDRAWALS[how.replace(" and its row swept", "")]!(s, id);
      if (how.endsWith("swept")) {
        await s.recover(10 * MINUTE);
        expect(await s.row(id)).toBeNull();
      }
      s.refused.set(FILE, denied);
      goOn.open();
      expectOk(await late);
      expect(s.files.has(FILE)).toBe(true);
      const seen = await s.status(id);
      expect(seen).toMatchObject(failing);
      expectReadable(seen?.error);
      s.refused.clear();
      for (let pass = 0; pass < 2; pass++) await s.recover(10 * MINUTE);
      expect(s.files.has(FILE)).toBe(false);
      expect(expectOk(await s.db.count(STATE, { id: { like: "lost-render:%" } }))).toBe(0);
      expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ stale: 0, failed: 0 });
    }
  });

  it("answers the database failure of an unpublish as before, without blaming the storage", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    expectOk(await s.content.remove("pages", id));
    const findMany = s.db.findMany.bind(s.db);
    s.db.findMany = findManyOf(async (collection, filter, options) =>
      filter.path === "/a" ? err(failure("TRANSIENT", "database busy")) : findMany(collection, filter, options),
    );
    expectErr(await s.now().unpublish("pages", id), "TRANSIENT");
    s.db.findMany = findMany;
    expect((await s.status(id))?.error).toMatch(
      /^the withdrawn page is still online, because the database did not say who owns its files: /,
    );
    expectOk(await s.now().unpublish("pages", id));
    expect(s.files.has(FILE)).toBe(false);
  });
});

describe("a withdrawal whose deletion has no answer yet", () => {
  const withdrawals: Record<string, { file: string; locale?: string; act: (s: Site, id: string) => Promise<unknown> }> =
    {
      "is withdrawn": { file: FILE, act: (s, id) => WITHDRAWALS["is withdrawn"]!(s, id) },
      "goes to the trash": { file: FILE, act: (s, id) => WITHDRAWALS["goes to the trash"]!(s, id) },
      "is deleted": { file: FILE, act: (s, id) => WITHDRAWALS["is deleted"]!(s, id) },
      "loses one language": {
        file: "site/en/a/index.html",
        locale: "en",
        act: async (s, id) => {
          expectOk(await s.content.removeTranslation("pages", id, "en"));
          await s.publish(id);
        },
      },
    };

  for (const [how, { file, locale = "de", act }] of Object.entries(withdrawals)) {
    it(`shows the page as online while the store is silent and after the process ended, when it ${how}`, async () => {
      const s = await setUp();
      const id = await s.create("a");
      expectOk(
        await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }),
      );
      await s.publish(id);
      const asked = gate();
      s.hooks.remove = async (key) => {
        if (key !== file) return;
        asked.open();
        await new Promise(() => {});
      };
      void act(s, id);
      await asked.opened;
      const online = {
        state: "live",
        path: `/${file.slice("site/".length, -"/index.html".length)}`,
        error: null,
        stale: true,
        staleFailed: false,
      };
      expect(await s.status(id, locale)).toMatchObject(online);
      expect((await s.row(id, locale))?.pendingRemoval).toMatchObject([{ keys: [file] }]);

      delete s.hooks.remove;
      await s.restart();
      expect(await s.status(id, locale)).toMatchObject(online);
      await s.recover();
      expect(s.files.has(file)).toBe(false);
      expect(await s.status(id, locale)).not.toMatchObject({ state: "live" });
    });
  }

  it("shows every language of a deleted page as online while the store is silent about the first", async () => {
    const s = await setUp();
    const id = await s.create("a");
    expectOk(
      await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }),
    );
    await s.publish(id);
    const asked = gate();
    s.hooks.remove = async (key) => {
      if (key !== FILE) return;
      asked.open();
      await new Promise(() => {});
    };
    expectOk(await s.content.remove("pages", id));
    void s.now().unpublish("pages", id);
    await asked.opened;
    for (const locale of ["de", "en"])
      expect(await s.row(id, locale), locale).toMatchObject({ state: "deleted", pendingRemoval: [{ own: false }] });
    delete s.hooks.remove;
    await s.restart();
    await s.recover();
    expect([...s.files.keys()].filter((key) => key.endsWith("index.html"))).toEqual([]);
  });

  it.each([
    ["type", { type: "old", locale: "de", path: "/old/x", file: "site/old/x/index.html" }],
    ["language", { type: "pages", locale: "fr", path: "/fr/a", file: "site/fr/a/index.html" }],
  ])(
    "names the files of a %s that is no longer delivered with the row that takes it offline",
    async (_what, { type, locale, path, file }) => {
      const s = await setUp();
      const id = await s.create("a");
      await s.publish(id);
      const left = `${type}/${id}/${locale}`;
      expectOk(
        await s.db.createOne<StatusRow>(STATUS, {
          ...(await s.row(id))!,
          id: left,
          type,
          locale,
          path,
          writtenKeys: { html: file },
          writtenHashes: null,
          depSet: null,
        }),
      );
      s.files.set(file, "<main>old</main>");
      s.refused.set(file, denied);
      const stored = async () => expectOk(await s.db.findOne<StatusRow>(STATUS, { id: left }));
      await s.recover();
      expect(await stored()).toMatchObject({
        state: "deleted",
        path: null,
        pendingRemoval: [{ path, keys: [file], own: false }],
      });
      if (type === "pages")
        expect(await s.status(id, locale)).toMatchObject({ state: "live", path, stale: true, error: null });
      await s.recover(10 * MINUTE);
      expect(expectOk(await s.now().readStaleStatus())).toMatchObject({
        failures: { total: 1, withoutType: type === "old" ? 1 : 0 },
        removals: 1,
      });
      if (type === "pages")
        expect(expectOk(await s.now().readTypeStatus(type)).failures).toMatchObject({
          total: 1,
          outputs: [{ type, docId: id, locale, path, what: "removal" }],
        });
      s.refused.clear();
      await s.recover(10 * MINUTE);
      expect(s.files.has(file)).toBe(false);
      expect(await stored()).toBeNull();
    },
  );
});

describe("a language with more files to delete than one recovery pass takes", () => {
  it("is taken offline 500 outputs at a time", async () => {
    const s = await setUp();
    const at = s.clock.at;
    for (let n = 0; n < 501; n++) {
      const file = `site/fr/${n}/index.html`;
      s.files.set(file, "<main>old</main>");
      const pendingRemoval = [{ path: `/fr/${n}`, keys: [file], own: false }];
      expectOk(
        await s.db.createOne<StatusRow>(STATUS, {
          id: `pages/${n}/fr`,
          type: "pages",
          docId: String(n),
          locale: "fr",
          state: "deleted",
          path: null,
          writtenKeys: {},
          error: null,
          withheld: null,
          publishedAt: at,
          updatedAt: at,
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
          pendingRemoval,
        }),
      );
    }
    await s.recover(10 * MINUTE);
    expect(s.files.size).toBe(1);
    await s.recover();
    expect(s.files.size).toBe(0);
  });
});

describe("a deleted page whose last render had failed", () => {
  it("shows the refused deletion, not the old error, and is one failure", async () => {
    for (const refuse of [true, false]) {
      const s = await setUp();
      const id = await s.create("a");
      await s.publish(id);
      s.answers.broken = true;
      await s.publish(id);
      expect(await s.status(id)).toMatchObject({ state: "error", error: "a block failed" });
      if (refuse) s.refused.set(FILE, denied);
      await WITHDRAWALS["is deleted"]!(s, id);
      expect((await s.row(id))?.error).toBeNull();
      const { failures } = expectOk(await s.now().readTypeStatus("pages"));
      if (!refuse) {
        expect(failures).toEqual({ total: 0, outputs: [] });
        continue;
      }
      expectReadable((await s.status(id))?.error);
      expect(failures).toMatchObject({ total: 1, outputs: [{ what: "removal", path: "/a" }] });
    }
  });

  it("does not bring back the error a row of an earlier release still holds", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    await WITHDRAWALS["is deleted"]!(s, id);
    expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: id }, { error: "a block failed" }));
    expectReadable((await s.status(id))?.error);
    expect(expectOk(await s.now().readTypeStatus("pages")).failures).toMatchObject({
      total: 1,
      outputs: [{ what: "removal" }],
    });
  });
});

describe("a file that was removed by hand while the store refuses deletions", () => {
  for (const how of ["is withdrawn", "is deleted"]) {
    it(`counts as deleted when the page ${how}, unless the store refuses to say so`, async () => {
      const s = await setUp();
      const id = await s.create("a");
      await s.publish(id);
      s.refused.set(FILE, denied);
      await WITHDRAWALS[how]!(s, id);
      s.files.delete(FILE);
      s.unreadable.add(FILE);
      await s.recover(10 * MINUTE);
      expect(await s.status(id)).toMatchObject(failing);
      s.unreadable.clear();
      await s.recover(30 * MINUTE);
      expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ stale: 0, failed: 0, failures: { total: 0 } });
      if (how === "is deleted") expect(await s.row(id)).toBeNull();
      else expect(await s.status(id)).toMatchObject({ state: "draft", path: null, error: null, stale: false });
    });
  }
});

describe("the compressed copy of a page the store refuses to delete", () => {
  const FRESH = "Neuer Titel";
  const rename = async (s: Site, id: string, title: string) => {
    expectOk(await s.content.update("pages", id, { title }));
    await s.publish(id);
  };
  const watchPairs = (s: Site) => {
    const pairs: Array<[string | undefined, string | undefined]> = [];
    s.hooks.put = async () => void pairs.push([s.files.get(FILE), s.files.get(COPY)]);
    return pairs;
  };

  it("is replaced before the page is, so the new page is live and no old copy stands beside it", async () => {
    const s = await setUp({ precompress: true });
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(COPY, denied);
    const pairs = watchPairs(s);
    await rename(s, id, FRESH);
    expect(pairs.length).toBeGreaterThan(0);
    for (const [page, copy] of pairs) if (page?.includes(FRESH)) expect(copy).toContain(FRESH);
    expect([s.files.get(FILE), s.files.get(COPY)]).toEqual([
      expect.stringContaining(FRESH),
      expect.stringContaining(FRESH),
    ]);
    expect(await s.status(id)).toMatchObject({ state: "live", error: null, stale: false });
    expect(s.errors).toEqual([]);
    expect(s.warnings.filter(({ data }) => JSON.stringify(data ?? null).includes(COPY))).toHaveLength(1);
  });

  it("is replaced too when copies are turned off, and stays a refused deletion of its own", async () => {
    const s = await setUp({ precompress: true });
    const id = await s.create("a");
    await s.publish(id);
    await s.restart({ precompress: false });
    s.refused.set(COPY, denied);
    for (const title of [FRESH, "Noch neuer"]) {
      const pairs = watchPairs(s);
      await rename(s, id, title);
      for (const [page, copy] of pairs) if (page?.includes(title)) expect(copy).toContain(title);
      expect([s.files.get(FILE), s.files.get(COPY)]).toEqual([
        expect.stringContaining(title),
        expect.stringContaining(title),
      ]);
      const seen = await s.status(id);
      expect(seen).toMatchObject({ state: "live", path: "/a", stale: true });
      expect(seen?.error).toMatch(/^the compressed copy of the page could not be deleted.*access denied/);
      expectReadable(seen?.error);
    }
    s.refused.clear();
    await s.recover(10 * MINUTE);
    expect([s.files.has(FILE), s.files.has(COPY)]).toEqual([true, false]);
    expect(await s.status(id)).toMatchObject({ state: "live", error: null, stale: false });
  });

  it("of a page that is gone does not stand beside the page that took its address over", async () => {
    const s = await setUp({ precompress: true });
    const id = await s.create("a");
    await s.publish(id);
    await s.restart({ precompress: false });
    s.refused.set(COPY, denied);
    await WITHDRAWALS["is deleted"]!(s, id);
    const successor = await s.create("a");
    await rename(s, successor, FRESH);
    expect(s.files.get(FILE)).toContain(FRESH);
    expect(s.files.get(COPY)).toContain(FRESH);
  });

  it("keeps the earlier page when it cannot be replaced either, and the status says why", async () => {
    const s = await setUp({ precompress: true });
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(COPY, denied);
    s.unwritable.add(COPY);
    await rename(s, id, FRESH);
    expect([s.files.get(FILE), s.files.get(COPY)]).toEqual([
      expect.stringContaining("Titel a"),
      expect.stringContaining("Titel a"),
    ]);
    const seen = await s.status(id);
    expect(seen).toMatchObject({ state: "error", path: "/a", stale: true });
    expect(seen?.error).toMatch(/^could not replace the compressed copy of the page.*access denied/);
  });

  it.each([
    ["the page", FILE],
    ["its copy", COPY],
  ])(
    "and a refused write of %s name no key and no bucket in the status or the overview, only in the log",
    async (_what, key) => {
      const s = await setUp({ precompress: true });
      const id = await s.create("a");
      s.unwritable.add(key);
      await s.publish(id);
      const seen = await s.status(id);
      const listed = expectOk(await s.now().readTypeStatus("pages")).failures.outputs;
      expect(listed).toMatchObject([{ what: "render", docId: id }]);
      for (const text of [seen?.error, seen?.staleError, listed[0]?.error]) {
        expect(text).toMatch(/access denied/);
        expect(text).not.toMatch(/site\/|index\.html|bucket|arn:/);
      }
      expect(s.errors).toHaveLength(1);
      expect(JSON.stringify(s.errors[0]?.data)).toContain(key);
      await s.recover(2 * MINUTE);
      expect((await s.status(id))?.staleError).not.toMatch(/site\/|index\.html|bucket|arn:/);
      expect(s.errors).toHaveLength(2);
      expect(JSON.stringify(s.errors[1]?.data)).toContain(key);
    },
  );
});

describe("the failures of a type", () => {
  const failures = async (s: Site) => {
    const { retrying } = expectOk(await s.now().readStaleStatus()).failures;
    return { ...expectOk(await s.now().readTypeStatus("pages")).failures, retrying };
  };
  const EVENTS = { dependencies: { render: "events", maxAttempts: 3, backoffSeconds: [60] } };

  it("are failed renders and refused deletions, newest first, each with its address, cause, start and the attempts left", async () => {
    const s = await setUp(EVENTS);
    const gone = await s.create("a");
    const broken = await s.create("broken");
    for (const id of [gone, broken]) await s.publish(id);
    expect(await failures(s)).toEqual({ total: 0, retrying: 0, outputs: [] });

    s.refused.set(FILE, denied);
    await WITHDRAWALS["is deleted"]!(s, gone);
    const refusedAt = s.clock.at;
    s.clock.at += MINUTE;
    s.answers.broken = true;
    await s.publish(broken);
    const seen = await failures(s);
    expect(seen).toMatchObject({
      total: 2,
      retrying: 2,
      outputs: [
        {
          type: "pages",
          docId: broken,
          locale: "de",
          path: "/broken",
          what: "render",
          error: "a block failed",
          since: s.clock.at,
          attemptsLeft: 2,
        },
        { type: "pages", docId: gone, locale: "de", path: "/a", what: "removal", since: refusedAt, attemptsLeft: 2 },
      ],
    });
    expect(seen.outputs[1]?.error).toContain("access denied");
    expectReadable(seen.outputs[1]?.error);

    for (let pass = 0; pass < 3; pass++) await s.recover(10 * MINUTE);
    expect(await failures(s)).toMatchObject({
      total: 2,
      retrying: 0,
      outputs: [
        { docId: broken, attemptsLeft: 0 },
        { docId: gone, since: refusedAt, attemptsLeft: 0 },
      ],
    });
    expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ stale: 0, failed: 2 });

    s.refused.clear();
    s.answers.broken = false;
    expectOk(await s.now().retryStale());
    for (let pass = 0; pass < 2; pass++) await s.recover(10 * MINUTE);
    expect(await failures(s)).toEqual({ total: 0, retrying: 0, outputs: [] });
  });

  it("are two for an output whose render failed while the file at its earlier address stays", async () => {
    const s = await setUp();
    const id = await s.create("a");
    await s.publish(id);
    s.refused.set(FILE, denied);
    expectOk(await s.content.update("pages", id, { slug: "b" }));
    await s.publish(id);
    s.answers.broken = true;
    await s.publish(id);
    const { total, outputs } = await failures(s);
    expect(total).toBe(2);
    expect(outputs.map(({ what, path }) => [what, path]).sort()).toEqual([
      ["removal", "/a"],
      ["render", "/b"],
    ]);
  });

  it("do not hold an output that only waits because contents changed, or whose deletion has not been answered", async () => {
    const s = await setUp();
    const [waiting, leaving] = [await s.create("waiting"), await s.create("a")];
    for (const id of [waiting, leaving]) await s.publish(id);
    expectOk(await s.now().markAll("pages"));
    const asked = gate();
    s.hooks.remove = async (key) => {
      if (key !== FILE) return;
      asked.open();
      await new Promise(() => {});
    };
    expectOk(await s.content.update("pages", leaving, { status: "draft" }));
    void s.now().publish("pages", leaving);
    await asked.opened;
    expect(expectOk(await s.now().readStaleStatus())).toMatchObject({
      failed: 0,
      failures: { total: 0, retrying: 0 },
      removals: 1,
    });
    expect(await failures(s)).toMatchObject({ total: 0, outputs: [] });
    expect(expectOk(await s.now().readStaleStatus()).stale).toBeGreaterThan(0);
  });

  it("hold a published page without a public path, which no attempt repeats", async () => {
    const s = await setUp();
    const id = await s.create("a");
    expectOk(await s.content.update("pages", id, { title: "English", status: "published" }, { locale: "en" }));
    await s.publish(id);
    expect(await failures(s)).toMatchObject({
      total: 1,
      retrying: 0,
      outputs: [{ docId: id, locale: "en", path: null, what: "render", error: "no public path", attemptsLeft: 0 }],
    });
  });

  it("are the 20 newest with the number of all", async () => {
    const s = await setUp();
    s.answers.broken = true;
    const ids: string[] = [];
    for (let n = 0; n < 23; n++) {
      s.clock.at += 1000;
      ids.push(await s.create(`page-${n}`));
      await s.publish(ids[n]!);
    }
    const { total, retrying, outputs } = await failures(s);
    expect([total, retrying]).toEqual([23, 23]);
    expect(outputs.map(({ docId }) => docId)).toEqual(ids.slice(3).reverse());
  });
});

describe("the files of a moved page that wait (renders as events)", () => {
  async function moved() {
    const s = await setUp({ movedFilesSeconds: 120 });
    const id = await s.create("a");
    await s.publish(id);
    expectOk(await s.content.update("pages", id, { slug: "b" }));
    await s.publish(id);
    return { s, id };
  }

  it("are deleted by the recovery pass once their time is over, and are no failure before", async () => {
    const { s } = await moved();
    await s.recover();
    expect([s.files.has(FILE), s.files.has("site/b/index.html")]).toEqual([true, true]);
    expect(expectOk(await s.now().readTypeStatus("pages")).failures.total).toBe(0);
    await s.recover(121_000);
    expect([s.files.has(FILE), s.files.has("site/b/index.html")]).toEqual([false, true]);
  });

  it("go at once with the page", async () => {
    const { s, id } = await moved();
    await WITHDRAWALS["is deleted"]!(s, id);
    expect([s.files.has(FILE), s.files.has("site/b/index.html")]).toEqual([false, false]);
  });

  it("stay when something else has been written there meanwhile", async () => {
    const { s } = await moved();
    s.files.set(FILE, "put there by hand");
    await s.recover(121_000);
    expect(s.files.has(FILE)).toBe(true);
  });
});
