import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic } from "./impl.ts";
import { configSchema } from "./module.ts";

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: { type: "text", required: true },
        status: { type: "enum", options: ["draft", "published"] },
        body: "json",
        aside: "json",
      },
    },
  },
};

function memoryBlobs(): Blobstore & { text(key: string): string | undefined } {
  const blobs = new Map<string, Uint8Array>();
  return {
    text: (key) => {
      const data = blobs.get(key);
      return data === undefined ? undefined : new TextDecoder().decode(data);
    },
    async put(key, data) {
      blobs.set(key, data);
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const data = blobs.get(from);
      if (data !== undefined) blobs.set(to, data);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
}

function documentDump(): Renderer {
  return {
    formats: () => ["html"],
    async render(input) {
      return ok({
        kind: "rendered",
        data: `<pre>${JSON.stringify(input.document)}</pre>`,
        contentType: "text/html",
        extension: "html",
      });
    },
  };
}

const text = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: "text", props: { text: id }, ...extra });

async function published(pages: Record<string, unknown>) {
  const content = await createContentDefault(model, createFakePersistence());
  const target = expectOk(await content.create("pages", { slug: "ziel", title: "Ziel", status: "published" }));
  const body = [
    text("intro"),
    { id: "teaser", type: "link", props: { href: `kestrel:pages:${target.id}` }, hidden: true },
    { id: "cols", type: "columns", slots: { left: [text("secret", { hidden: true })], right: [text("visible")] } },
  ];
  const page = expectOk(
    await content.create("pages", {
      slug: "start",
      title: "Start",
      status: "published",
      body,
      aside: [text("note", { hidden: true })],
    }),
  );
  const blobs = memoryBlobs();
  const delivery = await createDeliveryStatic(configSchema.parse({ types: { pages } }), {
    content,
    site: createSiteDefault(content),
    renderer: documentDump(),
    blobs,
    db: createFakePersistence(),
    logger: silentLogger,
  });
  expectOk(await delivery.publish("pages", page.id));
  const html = blobs.text("start/index.html");
  if (html === undefined) throw new Error("the page was not written");
  return { html, targetId: target.id, stored: expectOk(await content.get("pages", page.id)) };
}

describe("delivery/static: omitHiddenBlocks", () => {
  it("gives the renderer the document without hidden blocks in the named fields, before links are resolved", async () => {
    const { html, targetId, stored } = await published({ omitHiddenBlocks: ["body", "aside"] });
    const document = boundaryCast<Record<string, unknown>>(
      JSON.parse(html.slice("<pre>".length, -"</pre>".length)),
      "json",
    );
    expect(document.body).toEqual([
      text("intro"),
      { id: "cols", type: "columns", slots: { left: [], right: [text("visible")] } },
    ]);
    expect(document.aside).toEqual([]);
    expect(html).not.toContain("secret");
    expect(html).not.toContain(targetId);
    expect(document._links).toBeUndefined();
    expect(stored?.body).toHaveLength(3);
  });

  it("filters only the fields it names", async () => {
    const { html } = await published({ omitHiddenBlocks: ["aside"] });
    expect(html).toContain("secret");
    expect(html).not.toContain("note");
  });

  it("passes every block on when a type does not opt in", async () => {
    const { html, targetId } = await published({});
    expect(html).toContain("secret");
    expect(html).toContain("note");
    expect(html).toContain(targetId);
  });

  it("refuses a field that does not exist or is not json, and an empty list", async () => {
    const content = await createContentDefault(model, createFakePersistence());
    const deps = {
      content,
      site: createSiteDefault(content),
      renderer: documentDump(),
      blobs: memoryBlobs(),
      db: createFakePersistence(),
      logger: silentLogger,
    };
    await expect(
      createDeliveryStatic(configSchema.parse({ types: { pages: { omitHiddenBlocks: ["blocks"] } } }), deps),
    ).rejects.toThrow(/types\.pages\.omitHiddenBlocks: "pages" has no field "blocks"/);
    await expect(
      createDeliveryStatic(configSchema.parse({ types: { pages: { omitHiddenBlocks: ["title"] } } }), deps),
    ).rejects.toThrow(/types\.pages\.omitHiddenBlocks: "pages\.title" is not a json field/);
    expect(configSchema.safeParse({ types: { pages: { omitHiddenBlocks: [] } } }).success).toBe(false);
  });
});
