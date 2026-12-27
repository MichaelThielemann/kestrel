import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, type Delivery } from "./impl.ts";
import { createBackgroundLoop } from "./loop.ts";
import { configSchema } from "./module.ts";

interface Line {
  level: "warn" | "error";
  message: string;
  data: Record<string, unknown> | undefined;
}

const HTML = "site/kontakt/index.html";
const AGAIN = "publish the page again, or run delivery.publishAll:pages";

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: { type: "text", required: true },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};

const renderer: Renderer = {
  formats: () => ["html"],
  async render(input) {
    return ok({
      kind: "rendered",
      data: `<html><body><main><p>Text of ${String(input.document.title)}</p></main></body></html>`,
      contentType: "text/html",
      extension: "html",
    });
  },
};

function recorder(): { lines: Line[]; logger: Logger } {
  const lines: Line[] = [];
  return {
    lines,
    logger: {
      info: () => undefined,
      step: () => undefined,
      warn: (message, data) => void lines.push({ level: "warn", message, data }),
      error: (message, data) => void lines.push({ level: "error", message, data }),
    },
  };
}

async function harness() {
  const files = new Map<string, Uint8Array>();
  const blobs: Blobstore = {
    async put(key, data) {
      files.set(key, data);
      return ok();
    },
    get: async (key) => ok(files.get(key) ?? null),
    async remove(key) {
      files.delete(key);
      return ok();
    },
    move: async () => ok(),
    list: async (prefix) =>
      ok([...files].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
  const { lines, logger } = recorder();
  const db = createFakePersistence();
  const content = await createContentDefault(model, db);
  const config = configSchema.parse({
    types: { pages: {} },
    prefix: "site/",
    siteUrl: "https://example.org",
    sitemap: false,
    llms: { full: true },
    search: { enabled: true },
  });
  const start = (): Promise<Delivery> =>
    createDeliveryStatic(config, { content, site: createSiteDefault(content), renderer, blobs, db, logger });
  const page = expectOk(await content.create("pages", { slug: "kontakt", title: "Kontakt", status: "published" })).id;
  const textOf = (name: string): string => new TextDecoder().decode(files.get(`site/${name}`));
  const exportBoth = async (delivery: Delivery): Promise<Line[]> => {
    lines.length = 0;
    expectOk(await delivery.exportLlmsFull());
    expectOk(await delivery.exportSearchIndex());
    return [...lines];
  };
  return { db, files, lines, start, page, textOf, exportBoth };
}

describe("a page whose stored HTML cannot be used for the text files", () => {
  it.each([
    {
      what: "missing",
      level: "error",
      spoil: (files: Map<string, Uint8Array>) => void files.delete(HTML),
      cause: "is missing from the blob store",
    },
    {
      what: "another page's",
      level: "warn",
      spoil: (files: Map<string, Uint8Array>) => void files.set(HTML, new TextEncoder().encode("<main>Other</main>")),
      cause: "is not what the last render of the page stored",
    },
  ])(
    "names the page, the effect on each file and a fix that brings its text back when the HTML is $what",
    async ({ level, spoil, cause }) => {
      const { files, start, page, textOf, exportBoth } = await harness();
      expectOk(await (await start()).publish("pages", page));
      spoil(files);
      const delivery = await start();
      const data = { type: "pages", id: page, path: "/kontakt", hint: AGAIN };
      expect(await exportBoth(delivery)).toEqual([
        {
          level,
          message: `delivery/static: the stored HTML of /kontakt ${cause}, so llms-full.txt lists the page without its text`,
          data: { ...data, locale: "" },
        },
        {
          level,
          message: `delivery/static: the stored HTML of /kontakt ${cause}, so the search index leaves the page out`,
          data: { ...data, locale: "" },
        },
      ]);
      expect(textOf("llms-full.txt")).toContain("### Kontakt");
      expect(textOf("llms-full.txt")).not.toContain("Text of Kontakt");
      expect(JSON.parse(textOf("_search/und.json"))).toMatchObject({ entries: [] });

      expectOk(await delivery.publishAll("pages"));
      expect(await exportBoth(delivery)).toEqual([]);
      expect(textOf("llms-full.txt")).toContain("Text of Kontakt");
      expect(JSON.parse(textOf("_search/und.json"))).toMatchObject({
        entries: [{ url: "/kontakt", text: "Text of Kontakt" }],
      });
    },
  );
});

describe("the log line of work that goes on without what failed", () => {
  const refused = failure("TRANSIENT", "persistence/sqlite: the database is busy", {
    details: { reason: "storage-busy" },
    hint: "look for the other writer",
    cause: new Error("SQLITE_BUSY"),
  });
  const whole = {
    error: "persistence/sqlite: the database is busy",
    code: "TRANSIENT",
    reason: "storage-busy",
    hint: "look for the other writer",
    cause: "SQLITE_BUSY",
  };

  it("names the note of an upload that stayed, with the whole error", async () => {
    const { db, lines, start, page } = await harness();
    const notes: unknown[] = [];
    const deleteMany = db.deleteMany.bind(db);
    db.deleteMany = async (collection, filter) => {
      if (!String(filter.id).startsWith("lost-render:")) return deleteMany(collection, filter);
      notes.push(filter.id);
      return err(refused);
    };
    expectOk(await (await start()).publish("pages", page));
    expect(notes).toHaveLength(1);
    expect(lines.filter((line) => line.level === "error")).toMatchObject([
      {
        message: "delivery/static: could not drop the note of a finished upload, a later recovery pass settles it",
        data: { id: notes[0], ...whole },
      },
    ]);
  });

  it("carries the whole error of a failed background pass", async () => {
    const { lines, logger } = recorder();
    const loop = createBackgroundLoop(
      () => Promise.reject(new Error("the pass ended", { cause: refused })),
      logger,
      "delivery/static",
    );
    loop.wake();
    await expect.poll(() => lines.length).toBe(1);
    await loop.stop();
    expect(lines).toMatchObject([
      {
        message: "delivery/static: background pass failed, retrying",
        data: { error: "the pass ended", reason: "storage-busy", hint: "look for the other writer" },
      },
    ]);
  });
});
