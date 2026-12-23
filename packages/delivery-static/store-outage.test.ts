import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBlobstoreFilesystem } from "@michaelthielemann/kestrel-blobstore-filesystem/impl";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { StorageReason } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { responseForRun } from "@michaelthielemann/kestrel";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createDeliveryStatic, type Delivery } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import type { DeliveryError, StaleStatus } from "./types.ts";

const model: ContentModel = { types: { pages: { kind: "multi", fields: { slug: { type: "slug", required: true }, title: { type: "text", required: true }, status: { type: "enum", options: ["draft", "published"] } } } } };

const renderer: Renderer = {
  formats: () => ["html"],
  async render({ document }) {
    return ok({ kind: "rendered", data: `<html><body><main><h1>${String(document.title)}</h1></main></body></html>`, contentType: "text/html", extension: "html" });
  },
};

const CAUSES: Array<[name: string, cause: Error, reason: StorageReason]> = [
  ["no write permission", Object.assign(new Error("permission denied"), { code: "EACCES" }), "storage-access-denied"],
  ["a full disk", Object.assign(new Error("no space left on device"), { code: "ENOSPC" }), "storage-full"],
  ["S3 AccessDenied", Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }), "storage-access-denied"],
];

type ExportName = "indexes" | "llmsFull" | "search" | "data";

const EXPORTS: Array<[name: ExportName, step: string, run: (delivery: Delivery) => Promise<Result<{ entries: number }, DeliveryError>>]> = [
  ["indexes", "delivery.exportIndexes", (delivery) => delivery.exportIndexes()],
  ["llmsFull", "delivery.exportLlmsFull", (delivery) => delivery.exportLlmsFull()],
  ["search", "delivery.exportSearchIndex", (delivery) => delivery.exportSearchIndex()],
  ["data", "delivery.exportData", (delivery) => delivery.exportData()],
];

const instances: Delivery[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function harness(blobs: Blobstore, dependencies: Record<string, unknown> = { render: "events" }) {
  const db = createFakePersistence();
  const content = await createContentDefault(model, db);
  const config = configSchema.parse({ types: { pages: {} }, prefix: "site/", siteUrl: "https://example.org", robots: { policy: "allow" }, llms: { full: true }, search: { enabled: true }, data: { collections: { pages: { liveWhen: { status: "published" }, fields: ["title"] } } }, dependencies });
  const events = { emit: async () => {}, on: () => () => {} };
  const delivery = await createDeliveryStatic(config, { content, site: createSiteDefault(content), renderer, blobs, db, logger: silentLogger, events });
  instances.push(delivery);
  const publish = async (slug: string): Promise<string> => {
    const { id } = expectOk(await content.create("pages", { slug, title: slug, status: "published" }));
    expectOk(await delivery.publish("pages", id));
    return id;
  };
  const status = async (): Promise<StaleStatus> => expectOk(await delivery.readStaleStatus());
  return { content, delivery, publish, status, step: (name: string) => runPipeline(definePipeline({ name: "outage", steps: [name] }), {}, { modules: [{ module, instance: delivery }] }) };
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function setWritable(root: string, writable: boolean): Promise<void> {
  const folders = (await readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
  for (const folder of [root, ...folders]) await chmod(folder, writable ? 0o700 : 0o500);
}

describe("an export while the store refuses the write", () => {
  it.skipIf(process.getuid?.() === 0).each(EXPORTS)("records %s as failed with the reason in a folder without write permission, and as done by the next run after the fix", async (name, _step, run) => {
    const root = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "kestrel-delivery-outage-"));
    roots.push(root);
    const h = await harness(createBlobstoreFilesystem({ root }));
    await h.publish("kontakt");
    expect(expectOk(await run(h.delivery)).entries).toBeGreaterThan(0);
    expect((await h.status()).exports[name]).toMatchObject({ error: null });
    await h.publish("anfahrt");
    await setWritable(root, false);
    try {
      const failed = expectErr(await run(h.delivery), "TRANSIENT");
      expect(failed).toMatchObject({ retryable: false, details: { reason: "storage-access-denied" } });
      expect((await h.status()).exports[name]).toMatchObject({ entries: 0, error: expect.stringContaining("access denied") as unknown, reason: "storage-access-denied" });
    } finally {
      await setWritable(root, true);
    }
    const { entries } = expectOk(await run(h.delivery));
    const recorded = (await h.status()).exports[name];
    expect(recorded).toMatchObject({ entries, error: null });
    expect(recorded).not.toHaveProperty("reason");
  });

  it.each(EXPORTS)("answers the %s step with 503, the reason and no Retry-After when the disk is full", async (_name, step) => {
    const blobs = createFakeBlobstore();
    const h = await harness(blobs);
    await h.publish("kontakt");
    blobs.failWith(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
    const response = responseForRun(await h.step(step));
    expect(response.status).toBe(503);
    expect(response.headers["retry-after"]).toBeUndefined();
    const body: unknown = JSON.parse(String(response.body));
    expect(body).toMatchObject({ code: "TRANSIENT", retryable: false, details: { reason: "storage-full" }, error: expect.stringContaining("no space left") as unknown });
    expect(JSON.stringify(body)).not.toMatch(/quota|hint|device/);
  });

  it.each(EXPORTS)("records %s as failed when the store throws, and still throws", async (name, _step, run) => {
    const blobs = createFakeBlobstore();
    const bug = new TypeError("secret is not a function");
    let broken = false;
    const h = await harness({ ...blobs, put: async (...args) => (broken ? Promise.reject(bug) : blobs.put(...args)) });
    await h.publish("kontakt");
    expectOk(await run(h.delivery));
    await h.publish("anfahrt");
    broken = true;
    await expect(run(h.delivery)).rejects.toBe(bug);
    const recorded = (await h.status()).exports[name];
    expect(recorded).toMatchObject({ entries: 0, error: expect.stringContaining("the export stopped on an unexpected error") as unknown });
    expect(JSON.stringify(recorded)).not.toContain("secret");
    broken = false;
    expectOk(await run(h.delivery));
    expect((await h.status()).exports[name]).toMatchObject({ error: null });
  });
});

describe("the background loop over an outage of the store", () => {
  it.each(CAUSES)("repeats every export on its own until the store works again after %s", async (_name, cause, reason) => {
    const blobs = createFakeBlobstore();
    const h = await harness(blobs, { render: "background", indexesDelayMs: 0, backoffSeconds: [0] });
    await h.publish("kontakt");
    blobs.failWith(cause);
    expectOk(await h.delivery.requestIndexes());
    await until(async () => (await h.status()).exports.indexes?.reason === reason);
    blobs.recover();
    await until(async () => {
      const { indexes, llmsFull, search } = (await h.status()).exports;
      return [indexes, llmsFull, search].every((one) => one?.error === null && one.skipped === false);
    });
  });

  it.each(CAUSES)("renders after %s what is still within its attempts, and one retryStale the outputs that used them up", async (_name, cause) => {
    const blobs = createFakeBlobstore();
    const h = await harness(blobs, { render: "background", indexesDelayMs: 0, backoffSeconds: [0], maxAttempts: 2 });
    const ids = [await h.publish("kontakt"), await h.publish("anfahrt"), await h.publish("impressum")];
    blobs.failWith(cause);
    for (const id of ids) expectOk(await h.content.update("pages", id, { title: "Neu" }));
    expectOk(await h.delivery.markAll("pages"));
    await until(async () => (await h.status()).failed === ids.length);
    blobs.recover();
    expect(expectOk(await h.delivery.retryStale())).toEqual({ retried: ids.length });
    await until(async () => {
      const { stale, failed, rendering } = await h.status();
      return stale + failed + rendering === 0;
    });
    for (const slug of ["kontakt", "anfahrt", "impressum"]) expect(new TextDecoder().decode(expectOk(await blobs.get(`site/${slug}/index.html`)) ?? undefined)).toContain("Neu");
  });
});
