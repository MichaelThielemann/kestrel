import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBlobstoreFilesystem } from "@michaelthielemann/kestrel-blobstore-filesystem/impl";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { RenderAsset, Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic, type Delivery, type PublishStatus } from "./impl.ts";
import { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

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
const MAX_ATTEMPTS = 3;

const assets: RenderAsset[] = [];

const renderer: Renderer = {
  formats: () => ["html"],
  async render() {
    return ok({
      kind: "rendered",
      data: "<main><h1>Seite</h1></main>",
      contentType: "text/html",
      extension: "html",
      assets,
    });
  },
};

const ADDRESSES: Array<[name: string, address: string]> = [
  ["one part above 255 bytes", `/${"a".repeat(300)}`],
  ["a whole address longer than a path can be", `/${Array.from({ length: 20 }, () => "b".repeat(250)).join("/")}`],
];

const instances: Delivery[] = [];
const roots: string[] = [];

afterEach(async () => {
  assets.length = 0;
  for (const instance of instances.splice(0)) await instance.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function harness(precompress: boolean, backoffSeconds = 0) {
  const root = tempDir("kestrel-long-name-");
  roots.push(root);
  const stored = createBlobstoreFilesystem({ root });
  const written: string[] = [];
  const blobs: Blobstore = {
    ...stored,
    put: async (key, data, options) => (written.push(key), stored.put(key, data, options)),
  };
  const db = createFakePersistence();
  const content = await createContentDefault(model, db);
  const paths = createSiteDefault(content);
  const address: { value: string | null } = { value: null };
  const site: Site = { ...paths, pathOf: (...args) => address.value ?? paths.pathOf(...args) };
  const lines: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const logger: Logger = {
    ...silentLogger,
    error: (message, data) => {
      lines.push({ message, data });
    },
  };
  const config = configSchema.parse({
    types: { pages: {} },
    prefix: "site/",
    siteUrl: "https://example.org",
    robots: { policy: "allow" },
    orphanScanSeconds: null,
    precompress,
    dependencies: {
      render: "background",
      maxAttempts: MAX_ATTEMPTS,
      backoffSeconds: [backoffSeconds],
      indexesDelayMs: 0,
    },
  });
  const delivery = await createDeliveryStatic(config, {
    content,
    site,
    renderer,
    blobs,
    db,
    logger,
    events: { emit: async () => {}, on: () => () => {} },
  });
  instances.push(delivery);
  const create = async (slug: string): Promise<string> =>
    expectOk(await content.create("pages", { slug, title: slug, status: "published" })).id;
  const status = async (id: string): Promise<PublishStatus | undefined> =>
    expectOk(await delivery.status("pages", id))[0];
  return { root, delivery, address, lines, written, create, status };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const files = async (root: string): Promise<string[]> =>
  (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));

describe.each([false, true])(
  "publishing a page whose address is too long for the store, precompress %s",
  (precompress) => {
    it.each(ADDRESSES)(
      "answers the reason and the address and not the key, delivers nothing and gives up: %s",
      async (_name, address) => {
        const h = await harness(precompress);
        const id = await h.create("seite");
        h.address.value = address;
        const [published] = expectOk(await h.delivery.publish("pages", id));
        expect(published).toMatchObject({
          state: "error",
          reason: "storage-name-too-long",
          path: null,
          failedPath: address,
          publishedAt: null,
        });
        expect(published).not.toHaveProperty("failedAsset");
        expect(published?.error).toContain("name or path longer than the storage allows");
        expect(published?.error).not.toMatch(/index\.html|site\//);
        await until(async () => (await h.status(id))?.staleFailed === true);
        const settled = await h.status(id);
        expect(settled).toMatchObject({ state: "error", staleReason: "storage-name-too-long", failedPath: address });
        expect(h.written.filter((key) => key.endsWith("/index.html")).length).toBe(MAX_ATTEMPTS);
        expect((await files(h.root)).filter((file) => file.endsWith("index.html"))).toEqual([]);
        expect(expectOk(await h.delivery.readTypeStatus("pages")).failures.outputs).toMatchObject([
          { what: "render", reason: "storage-name-too-long", path: null, failedPath: address, attemptsLeft: 0 },
        ]);
        expect(expectOk(await h.delivery.readTypeStatus("pages")).failures.total).toBe(1);
        expect(JSON.stringify(h.lines)).toContain(`write \\"site${address.slice(0, 200)}`);
        expect(h.lines.filter(({ message }) => message.includes("delete"))).toEqual([]);
        expectOk(await h.delivery.unpublish("pages", id));
        expect(await h.status(id)).toBeUndefined();
      },
    );

    it("keeps the files of the earlier address, shows the new one and forgets it once the page is stored", async () => {
      const h = await harness(precompress, 3600);
      const id = await h.create("seite");
      expectOk(await h.delivery.publish("pages", id));
      const before = await files(h.root);
      const long = `/${"a".repeat(300)}`;
      h.address.value = long;
      const [failed] = expectOk(await h.delivery.publish("pages", id));
      expect(failed).toMatchObject({
        state: "error",
        path: "/seite",
        failedPath: long,
        reason: "storage-name-too-long",
      });
      expect(await files(h.root)).toEqual(expect.arrayContaining(before.filter((file) => file.includes("seite"))));
      h.address.value = null;
      const [stored] = expectOk(await h.delivery.publish("pages", id));
      expect(stored).toMatchObject({ state: "live", path: "/seite", error: null });
      expect(stored).not.toHaveProperty("failedPath");
    });

    it("names the asset of the renderer that was too long, beside the address of the page", async () => {
      const h = await harness(precompress, 3600);
      const id = await h.create("seite");
      const asset = `/_assets/${"a".repeat(300)}.js`;
      assets.push({ path: asset, data: "1", contentType: "text/javascript" });
      const [failed] = expectOk(await h.delivery.publish("pages", id));
      expect(failed).toMatchObject({
        state: "error",
        reason: "storage-name-too-long",
        failedPath: "/seite",
        failedAsset: asset,
      });
      expect(expectOk(await h.delivery.readTypeStatus("pages")).failures.outputs).toMatchObject([
        { failedPath: "/seite", failedAsset: asset },
      ]);
      assets.length = 0;
      const [stored] = expectOk(await h.delivery.publish("pages", id));
      expect(stored).toMatchObject({ state: "live", error: null });
      expect(stored).not.toHaveProperty("failedAsset");
    });
  },
);
