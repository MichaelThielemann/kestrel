import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err } from "@michaelthielemann/kestrel/result";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { bootSite, ROUTES, stopSites, type Site, type SiteOptions } from "./__fixtures__/site.ts";

afterEach(stopSites);

const statuses = (site: Site, pages: ReadonlyArray<{ id: string }>): Promise<unknown[]> => Promise.all(pages.map(async ({ id }) => (await site.page(id))?.status));

function server(options: SiteOptions = {}): (more?: SiteOptions) => Promise<Site> {
  const kept = { file: join(tempDir("kestrel-bulk-"), "site.db"), blobs: createFakeBlobstore(), ...options };
  return (more = {}) => bootSite({ ...kept, ...more });
}

async function endsAt(site: Site, moment: "before" | "after" | "end", id: string | undefined, boot: () => Promise<Site>): Promise<Site> {
  await new Promise<void>((resolve) => {
    site.hooks[moment] = (entry) => {
      if (entry !== id) return;
      site.kill();
      resolve();
    };
  });
  await site.stop();
  const next = await boot();
  await next.age();
  return next;
}

describe.each(["direct", "queue"] as const)("a bulk job and the end of the process with events-%s", (delivery) => {
  it("goes on after a restart and writes an entry only once whose write was stored and whose run was lost", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const pages = await first.addPages(["One", "Two", "Three"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "after", pages[1]?.id, boot);
    const written = await second.page(pages[1]?.id ?? "");
    expect(written?.status).toBe("published");
    expect((await second.entryRows(id))[1]).toMatchObject({ state: "running", written: true });
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 3, failed: 0 });
    expect((await second.page(pages[1]?.id ?? ""))?.updatedAt).toBe(written?.updatedAt);
    expect(await statuses(second, pages)).toEqual(["published", "published", "published"]);
  });

  it("deletes the rest after a restart and counts the document deleted before it as done", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const pages = await first.addPages(["One", "Two"]);
    const { id } = await first.start("startDeletePages", "owner", pages);
    const second = await endsAt(first, "after", pages[0]?.id, boot);
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await Promise.all(pages.map((page) => second.page(page.id)))).toEqual([null, null]);
  });

  it("runs an entry again whose run was lost before the write", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const pages = await first.addPages(["One", "Two"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "before", pages[0]?.id, boot);
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect((await second.entryRows(id))[0]?.attempts).toBe(2);
    await expect.poll(() => second.audited()).toHaveLength(2);
  });

  it("gives an entry up whose every run was lost, and says what is known of it", async () => {
    const boot = server({ delivery, bulk: { maxAttempts: 1 } });
    const first = await boot();
    const pages = await first.addPages(["One"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "before", pages[0]?.id, boot);
    const job = await second.until("owner", id, "finished");
    expect(job.failures.items).toEqual([{ id: pages[0]?.id, code: "TRANSIENT", message: expect.stringMatching(/no run reported an outcome \(attempts: 1\).*nothing was written/) as unknown, details: { reason: "run-lost", attempts: 1 }, fix: expect.stringContaining("try the entry again") as unknown, retryable: true }]);
    await second.answered("retryBulkJob", "owner", { params: { id } });
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
  });

  it.each(["after", "end"] as const)("counts a medium as deleted whose blobs were gone before the outcome was recorded, without a second event or audit entry (%s)", async (moment) => {
    const boot = server({ delivery });
    const first = await boot();
    const media = [await first.addMedia("one.pdf"), await first.addMedia("two.pdf")];
    const { id } = await first.start("startDeleteMedias", "owner", media.map((medium) => ({ id: medium })));
    const second = await endsAt(first, moment, media[0], boot);
    expect(await second.folder(media[0] ?? "")).toBeNull();
    expect((await second.entryRows(id))[0]).toMatchObject({ state: "running" });
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await second.folder(media[1] ?? "")).toBeNull();
    const audited = moment === "end" ? media : [media[1]];
    await expect.poll(async () => (await second.audited()).sort()).toEqual(audited.map((medium) => `media.deleted ${medium ?? ""}`).sort());
  });

  it.each(["after", "end"] as const)("counts a medium as moved that lay in the folder before the outcome was recorded, without a second event or audit entry (%s)", async (moment) => {
    const boot = server({ delivery });
    const first = await boot();
    const media = [await first.addMedia("one.pdf"), await first.addMedia("two.pdf")];
    const { id } = await first.start("startMoveMedias", "owner", media.map((medium) => ({ id: medium })), { body: { folder: "brochures/2026" } });
    const second = await endsAt(first, moment, media[0], boot);
    expect(await second.folder(media[0] ?? "")).toBe("brochures/2026");
    expect((await second.entryRows(id))[0]).toMatchObject({ state: "running" });
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await second.folder(media[1] ?? "")).toBe("brochures/2026");
    const audited = moment === "end" ? media : [media[1]];
    await expect.poll(async () => (await second.audited()).sort()).toEqual(audited.map((medium) => `media.updated ${medium ?? ""}`).sort());
  });

  it("deletes a medium whose run was lost before its blobs were touched", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const media = [await first.addMedia("one.pdf")];
    const { id } = await first.start("startDeleteMedias", "owner", media.map((medium) => ({ id: medium })));
    const second = await endsAt(first, "before", media[0], boot);
    expect(await second.folder(media[0] ?? "")).toBe("");
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await second.folder(media[0] ?? "")).toBeNull();
    await expect.poll(() => second.audited()).toEqual([`media.deleted ${media[0] ?? ""}`]);
  });
});

describe("a bulk job on media", () => {
  it("reports a medium that was gone before the job reached it as the single action does", async () => {
    const site = await bootSite();
    const medium = await site.addMedia("one.pdf");
    await site.answered("deleteMedia", "owner", { params: { id: medium } });
    const single = await site.run("updateMedia", "owner", { params: { id: medium }, body: { folder: "brochures" } });
    const { id } = await site.start("startMoveMedias", "owner", [{ id: medium }], { body: { folder: "brochures" } });
    const job = await site.until("owner", id, "finished");
    expect(single.status).toBe(404);
    expect(job.failures.items).toEqual([{ id: medium, code: single.code, message: single.error, retryable: false }]);
  });

  it("deletes a medium again whose files the store refused to remove, instead of taking it for deleted", async () => {
    const blobs = createFakeBlobstore();
    const remove = blobs.remove.bind(blobs);
    let refusals = 0;
    blobs.remove = async (key) => {
      if (refusals === 0) return remove(key);
      refusals -= 1;
      return err(failure("TRANSIENT", "the store is busy"));
    };
    const site = await bootSite({ blobs });
    const medium = await site.addMedia("one.pdf");
    const files = async () => expectOk(await blobs.list("media/")).length;
    expect(await files()).toBe(1);
    refusals = 1;
    const { id } = await site.start("startDeleteMedias", "owner", [{ id: medium }]);
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await files()).toBe(0);
    expect(await site.audited()).toEqual([`media.deleted ${medium}`]);
  });

  it("reports a step that failed behind the event of a medium, and neither deletes the medium nor raises the event again", async () => {
    const site = await bootSite();
    const medium = await site.addMedia("one.pdf");
    let failures = 0;
    site.hooks.end = () => {
      failures += 1;
      return failure("TRANSIENT", "the relay is busy");
    };
    const { id } = await site.start("startDeleteMedias", "owner", [{ id: medium }]);
    const job = await site.until("owner", id, "finished");
    expect(job.failures.items).toEqual([{ id: medium, code: "TRANSIENT", message: "the relay is busy", fix: expect.stringContaining("the change is stored") as unknown, retryable: false, runId: expect.any(String) as unknown }]);
    expect(failures).toBe(1);
    expect(await site.audited()).toEqual([`media.deleted ${medium}`]);
  });

  it("is not booted without a module that knows the media", async () => {
    await expect(bootSite({ media: false })).rejects.toThrow(/the route bulkMoveMedia .*no media@1 provider/);
  });
});

describe("a bulk job on a copy of the data", () => {
  it("is stored and rests with the reason, and goes on once the server starts without the local start", async () => {
    const boot = server();
    const copy = await boot({ localStart: true });
    const pages = await copy.addPages(["One"]);
    const rests = { code: "local-start", message: expect.any(String) as unknown, fix: expect.any(String) as unknown };
    const { id } = await copy.start("startPublishPages", "owner", pages);
    const other = await copy.start("startPublishPages", "owner", pages);
    expect(await copy.advance()).toMatchObject({ status: 503, code: "TRANSIENT", retryable: false, details: { reason: "local-start" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await copy.job("owner", id)).toMatchObject({ state: "running", open: 1, rests });
    expect(await statuses(copy, pages)).toEqual(["draft"]);
    const cancelled = await copy.answered("cancelBulkJob", "owner", { params: { id: other.id } });
    expect(cancelled).toMatchObject({ state: "cancelled" });
    expect(cancelled).not.toHaveProperty("rests");
    await copy.stop();
    const site = await boot();
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 1 });
    expect(job).not.toHaveProperty("rests");
  });
});

describe("a bulk job the site can no longer run", () => {
  it("stops with the reason once its action is gone, and the entries stay as they were", async () => {
    const boot = server();
    const copy = await boot({ localStart: true });
    const pages = await copy.addPages(["One"]);
    const { id } = await copy.start("startPublishPages", "owner", pages);
    await copy.stop();
    const site = await boot({ routes: ROUTES.filter(({ pipeline }) => pipeline !== "bulkPublishPage") });
    expect(await site.until("owner", id, "stopped")).toMatchObject({ open: 1, stop: { code: "action-gone", message: expect.stringContaining("bulkPublishPage") as unknown, fix: expect.any(String) as unknown }, left: { items: [pages[0]?.id] } });
    expect(await statuses(site, pages)).toEqual(["draft"]);
  });
});

describe("the end of a bulk job", () => {
  const DAY = 86_400_000;

  it("keeps the job for seven days, then removes it with its entries", async () => {
    const site = await bootSite();
    const { id } = await site.start("startPublishPages", "owner", await site.addPages(["One"]));
    const job = await site.until("owner", id, "finished");
    expect(Math.abs((job.expiresAt ?? 0) - Date.now() - 7 * DAY)).toBeLessThan(60_000);
    await site.advance();
    expect(await site.jobRows()).toHaveLength(1);
    await site.kestrel.contracts.get(PERSISTENCE).updateMany("bulk_jobs", { id }, { expiresAt: Date.now() - 1 });
    expect(await site.advance()).toMatchObject({ status: 200, result: { removed: 1 } });
    expect([await site.jobRows(), await site.entryRows(id)]).toEqual([[], []]);
  });

  it("lets the user remove an ended job at once, not one under way", async () => {
    const site = await bootSite();
    const pages = await site.addPages(["One"]);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    site.hooks.before = () => held;
    const { id } = await site.start("startPublishPages", "owner", pages);
    expect(await site.run("removeBulkJob", "owner", { params: { id } })).toMatchObject({ status: 409, details: { reason: "under-way", state: "running" } });
    expect(await site.run("retryBulkJob", "owner", { params: { id } })).toMatchObject({ status: 409, details: { reason: "under-way", state: "running" } });
    release();
    await site.until("owner", id, "finished");
    expect(await site.answered("removeBulkJob", "owner", { params: { id } })).toEqual({ id });
    expect([await site.jobRows(), await site.entryRows(id)]).toEqual([[], []]);
    expect(await site.run("bulkJob", "owner", { params: { id } })).toMatchObject({ status: 404 });
  });

  it("removes a job whose removal was cut short, and one that never got its entries", async () => {
    const site = await bootSite();
    const db = site.kestrel.contracts.get(PERSISTENCE);
    const jobs = [];
    for (const title of ["One", "Two"]) jobs.push((await site.start("startPublishPages", "owner", await site.addPages([title]))).id);
    for (const id of jobs) await site.until("owner", id, "finished");
    await db.updateMany("bulk_jobs", { id: jobs[0] }, { phase: "removing" });
    await db.updateMany("bulk_jobs", { id: jobs[1] }, { phase: "starting", expiresAt: null });
    expect(await site.advance()).toMatchObject({ result: { removed: 1 } });
    await site.age();
    expect(await site.advance()).toMatchObject({ result: { removed: 1 } });
    expect(await site.jobRows()).toEqual([]);
  });
});
