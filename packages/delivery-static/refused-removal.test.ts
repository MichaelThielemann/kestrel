import { afterEach, describe, expect, it, vi } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { customFailure, err, failure, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { findManyOf } from "@michaelthielemann/kestrel-contracts/testing/findMany";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, OUTPUT_STALE, STATE, STATUS, type Delivery, type OutputTarget, type PublishStatus, type StatusRow } from "./impl.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: { slug: { type: "slug", required: true, localized: true }, title: { type: "text", localized: true }, status: { type: "enum", options: ["draft", "published", "expired"], localized: true } } } },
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
  Object.assign(new Error(`User is not authorized to perform s3:DeleteObject on arn:aws:s3:::bucket-of-the-site/${key}`), { name: "AccessDenied", $fault: "client", $metadata: { httpStatusCode: 403, attempts: 1 } });

const REFUSALS: Record<string, Refusal> = {
  "throws AccessDenied": (key) => Promise.reject(accessDenied(key)),
  "answers TRANSIENT": async (key) => err(failure("TRANSIENT", `blobstore/s3: remove "bucket-of-the-site/${key}" failed`, { cause: Object.assign(new Error("slow"), { name: "SlowDown" }) })),
  "throws a timeout": (key) => Promise.reject(Object.assign(new Error(`socket timed out for bucket-of-the-site/${key}`), { name: "TimeoutError" })),
};

const denied: Refusal = REFUSALS["throws AccessDenied"]!;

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
  const hooks: { put?: (key: string) => Promise<void>; remove?: (key: string) => Promise<void> } = {};
  const blobs: Blobstore = {
    async put(key, data) {
      files.set(key, key.endsWith(".gz") ? "packed" : new TextDecoder().decode(data));
      await hooks.put?.(key);
      return ok();
    },
    async get(key) {
      const found = files.get(key);
      return ok(found === undefined || key.endsWith(".gz") ? null : new TextEncoder().encode(found));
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
    list: async (prefix) => ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, text]) => ({ key, size: text.length }))),
  };
  const answers = { redirected: false, broken: false, error: "a block failed" };
  const renders: string[] = [];
  const renderer: Renderer = {
    formats: () => ["html"],
    async render({ path, document }) {
      renders.push(path);
      if (answers.broken) return err(customFailure("RENDER_FAILED", 500, answers.error));
      if (answers.redirected) return ok({ kind: "withheld", reason: "redirected", target: "/ziel" });
      return ok({ kind: "rendered", data: `<main><h1>${String(document.title)}</h1></main>`, contentType: "text/html", extension: "html" });
    },
  };
  const jobs: OutputTarget[] = [];
  const events = {
    async emit(name: string, data: Record<string, unknown>) {
      if (name === OUTPUT_STALE) jobs.push({ type: String(data.type), docId: String(data.docId), locale: String(data.locale) });
    },
    on: () => () => {},
  };
  const errors: Array<{ message: string; data: unknown }> = [];
  const logger: Logger = { step() {}, info() {}, warn() {}, error: (message, data) => void errors.push({ message, data }) };
  const start = async (more: Record<string, unknown> = {}): Promise<Delivery> => {
    const parsed = configSchema.parse({ types: { pages: {} }, prefix: "site/", robots: { policy: "allow" }, dependencies: { render: "events" }, orphanScanSeconds: null, ...config, ...more });
    const delivery = await createDeliveryStatic(parsed, { content, site: createSiteDefault(content), renderer, blobs, db, logger, events }, () => clock.at);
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
  const status = async (id: string, locale = "de"): Promise<PublishStatus | undefined> => expectOk(await delivery.status("pages", id)).find((entry) => entry.locale === locale);
  const row = async (id: string, locale = "de"): Promise<StatusRow | null> => expectOk(await db.findOne<StatusRow>(STATUS, { type: "pages", docId: id, locale }));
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
  return { db, content, files, refused, tried, hooks, answers, kept, renders, jobs, errors, clock, create, publish, status, row, recover, restart, now: () => delivery };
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
        if (after !== undefined) expect(after).toMatchObject({ state: "draft", path: null, error: null, stale: false, staleError: null });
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
    expectOk(await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }));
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

  it.each([[COPY, FILE], [FILE, COPY]])("is no other file: %s stays, %s goes", async (stays, goes) => {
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
    expectOk(await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }));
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
      for (let job = s.jobs.shift(); job !== undefined; job = s.jobs.shift()) expectOk(await s.now().republishOutput(job));
      expect(s.files.has(FILE)).toBe(false);
      expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ stale: 0, failed: 0 });
    });
  }

  it("are made by the background loop, which stops after the last one", async () => {
    for (const how of ["is withdrawn", "is deleted"]) {
      const s = await setUp({ dependencies: { render: "background", maxAttempts: 4, backoffSeconds: [0] }, llms: { full: false } });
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
    expectOk(await s.content.update("pages", id, { slug: "a", title: "English", status: "published" }, { locale: "en" }));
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
    "is withdrawn": async (s, id) => void expectOk(await s.content.update("pages", id, { status: "published", title: "Wieder da" })),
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
    for (let next = s.jobs.shift(); next !== undefined; next = s.jobs.shift()) expectOk(await s.now().republishOutput(next));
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
    expect(await s.status(id)).toMatchObject({ state: "withheld", withheld: { filesKept: false }, error: null, stale: false });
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
    expect(await s.status(id)).toMatchObject({ state: "error", path: "/b", error: "a block failed", stale: true, staleError: "a block failed" });
    s.refused.clear();
    await s.recover(10 * MINUTE);
    expect(s.files.has(FILE)).toBe(false);
    expect(await s.status(id)).toMatchObject({ state: "error", path: "/b", error: "a block failed", stale: true });
    s.answers.broken = false;
    for (let pass = 0; pass < 3; pass++) await s.recover(30 * MINUTE);
    expect(await s.status(id)).toMatchObject({ state: "live", path: "/b", error: null, stale: false });
  });

  it("shows when the file is that of a render that ended after the page was withdrawn", async () => {
    for (const how of ["is withdrawn", "is deleted"]) {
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
      await WITHDRAWALS[how]!(s, id);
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
    s.db.findMany = findManyOf(async (collection, filter, options) => (filter.path === "/a" ? err(failure("TRANSIENT", "database busy")) : findMany(collection, filter, options)));
    expectErr(await s.now().unpublish("pages", id), "TRANSIENT");
    s.db.findMany = findMany;
    expect((await s.status(id))?.error).toMatch(/reach its database/);
    expectOk(await s.now().unpublish("pages", id));
    expect(s.files.has(FILE)).toBe(false);
  });
});

describe("the failures the delivery overview lists", () => {
  const failures = async (s: Site) => expectOk(await s.now().readStaleStatus()).failures;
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
        { type: "pages", docId: broken, locale: "de", path: "/broken", what: "render", error: "a block failed", since: s.clock.at, attemptsLeft: 2 },
        { type: "pages", docId: gone, locale: "de", path: "/a", what: "removal", since: refusedAt, attemptsLeft: 2 },
      ],
    });
    expect(seen.outputs[1]?.error).toContain("AccessDenied");
    expectReadable(seen.outputs[1]?.error);

    for (let pass = 0; pass < 3; pass++) await s.recover(10 * MINUTE);
    expect(await failures(s)).toMatchObject({ total: 2, retrying: 0, outputs: [{ docId: broken, attemptsLeft: 0 }, { docId: gone, since: refusedAt, attemptsLeft: 0 }] });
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
    expect(outputs.map(({ what, path }) => [what, path]).sort()).toEqual([["removal", "/a"], ["render", "/b"]]);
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
    expect(expectOk(await s.now().readStaleStatus())).toMatchObject({ failed: 0, failures: { total: 0, retrying: 0, outputs: [] } });
    expect(expectOk(await s.now().readStaleStatus()).stale).toBeGreaterThan(0);
  });

  it("hold a published page without a public path, which no attempt repeats", async () => {
    const s = await setUp();
    const id = await s.create("a");
    expectOk(await s.content.update("pages", id, { title: "English", status: "published" }, { locale: "en" }));
    await s.publish(id);
    expect(await failures(s)).toMatchObject({ total: 1, retrying: 0, outputs: [{ docId: id, locale: "en", path: null, what: "render", error: "no public path", attemptsLeft: 0 }] });
  });

  it("are the 20 newest with the number of all, and a long error is cut", async () => {
    const s = await setUp();
    s.answers.broken = true;
    s.answers.error = `first line ${"x".repeat(1000)}\n    at secondLine`;
    const ids: string[] = [];
    for (let n = 0; n < 23; n++) {
      s.clock.at += 1000;
      ids.push(await s.create(`page-${n}`));
      await s.publish(ids[n]!);
    }
    const { total, retrying, outputs } = await failures(s);
    expect([total, retrying]).toEqual([23, 23]);
    expect(outputs.map(({ docId }) => docId)).toEqual(ids.slice(3).reverse());
    for (const { error } of outputs) expect(error).toMatch(/^first line x{1,300}…$/);
  });
});
