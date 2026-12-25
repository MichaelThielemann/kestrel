import { afterEach, describe, expect, it } from "vitest";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { bootSite, stopSites } from "./__fixtures__/site.ts";

afterEach(stopSites);

describe("starting a bulk job", () => {
  it("answers the same job to a double click, to a repeat after a lost answer and to one after the job ended", async () => {
    const site = await bootSite();
    const pages = await site.addPages(["One", "Two"]);
    const click = () => site.start("startPublishPages", "owner", pages, { requestKey: "a click" });
    const clicks = await Promise.all([click(), click(), click()]);
    expect(new Set(clicks.map((job) => job.id)).size).toBe(1);
    const id = clicks[0]?.id ?? "";
    expect((await site.jobRows()).length).toBe(1);
    expect(await site.entryRows(id)).toHaveLength(2);
    const ended = await site.until("owner", id, "finished");
    expect(await click()).toMatchObject({ id, state: "finished", done: ended.done });
    expect(await site.jobRows()).toHaveLength(1);
  });

  it("completes a job whose first request ended before its entries were stored", async () => {
    const site = await bootSite();
    const pages = await site.addPages(["One"]);
    const { id } = await site.start("startPublishPages", "owner", pages, { requestKey: "cut short" });
    await site.until("owner", id, "finished");
    const db = site.kestrel.contracts.get(PERSISTENCE);
    await db.deleteMany("bulk_entries", { jobId: id });
    await db.updateMany("bulk_jobs", { id }, { phase: "starting", endedAt: null, expiresAt: null });
    expect(await site.answered("bulkJobs", "owner")).toMatchObject({ items: [] });
    expect(await site.start("startPublishPages", "owner", pages, { requestKey: "cut short" })).toMatchObject({ id, open: 1 });
    expect(await site.entryRows(id)).toHaveLength(1);
  });

  it("leaves nothing behind and says so when the account is deleted while the job is stored", async () => {
    const site = await bootSite();
    const ada = await site.addUser("ada", ["editor"]);
    const pages = await site.addPages(["One", "Two"]);
    const db = site.kestrel.contracts.get(PERSISTENCE);
    const createMany = db.createMany.bind(db);
    db.createMany = async (collection, rows) => {
      if (collection === "bulk_entries") await site.answered("deleteUser", "owner", { params: { id: ada } });
      return createMany(collection, rows);
    };
    const started = await site.run("startPublishPages", "ada", { body: { requestKey: "key", selection: { kind: "entries", entries: pages } } });
    expect(started).toMatchObject({ status: 409, details: { reason: "removed-meanwhile" } });
    expect([expectOk(await db.count("bulk_jobs", {})), expectOk(await db.count("bulk_entries", {}))]).toEqual([0, 0]);
  });

  it("refuses the key of another job, and takes the same key from another user", async () => {
    const site = await bootSite();
    await site.addUser("ada", ["editor"]);
    const [one, two] = await site.addPages(["One", "Two"]);
    if (one === undefined || two === undefined) throw new Error("two pages");
    const first = await site.start("startPublishPages", "owner", [one], { requestKey: "key" });
    const body = (entry: { id: string; updatedAt: number }) => ({ requestKey: "key", selection: { kind: "entries", entries: [entry] } });
    expect(await site.run("startPublishPages", "owner", { body: body(two) })).toMatchObject({ status: 409, details: { reason: "request-key-used" } });
    expect(await site.run("startUnpublishPages", "owner", { body: body(one) })).toMatchObject({ status: 409, details: { reason: "request-key-used" } });
    expect((await site.start("startPublishPages", "ada", [two], { requestKey: "key" })).id).not.toBe(first.id);
  });

  it("allows as many jobs under way per account as the site says, also when they start at the same time", async () => {
    const site = await bootSite({ bulk: { maxOpenJobs: 2 } });
    const pages = await site.addPages(["One", "Two", "Three", "Four"]);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    site.hooks.before = () => held;
    const starts = await Promise.all(pages.map((page, index) => site.run("startPublishPages", "owner", { body: { requestKey: `at once ${index}`, selection: { kind: "entries", entries: [page] } } })));
    expect(starts.map((started) => started.status).sort()).toEqual([200, 200, 409, 409]);
    expect(starts.find((started) => started.status === 409)).toMatchObject({ details: { reason: "too-many-jobs", max: 2 } });
    await site.addUser("ada", ["editor"]);
    expect(await site.start("startPublishPages", "ada", [pages[0] ?? { id: "" }])).toMatchObject({ state: "running" });
    release();
    await expect.poll(async () => (await site.jobRows()).every((job) => job.phase === "finished")).toBe(true);
    expect(await site.start("startPublishPages", "owner", [pages[3] ?? { id: "" }])).toMatchObject({ state: "running" });
  });

  it("refuses a selection it cannot run, each cause with a reason of its own, and stores nothing", async () => {
    const site = await bootSite({ bulk: { maxEntries: 2 } });
    const at = 1;
    const refusal = async (pipeline: string, selection: Record<string, unknown>, body?: Record<string, unknown>) => {
      const { status, details } = await site.run(pipeline, "owner", { body: { requestKey: "key", selection, ...(body === undefined ? {} : { body }) } });
      return { status, ...details };
    };
    const entries = (...ids: string[]) => ({ kind: "entries", entries: ids.map((id) => ({ id, updatedAt: at })) });
    expect(await refusal("startPublishPages", { kind: "query" })).toEqual({ status: 400, reason: "selection-kind", kind: "query" });
    expect(await refusal("startPublishPages", { kind: "entries" })).toEqual({ status: 400, reason: "no-entries" });
    expect(await refusal("startPublishPages", entries("a", "b", "c"))).toEqual({ status: 400, reason: "too-many-entries", max: 2, count: 3 });
    expect(await refusal("startPublishPages", entries("a", "a"))).toEqual({ status: 400, reason: "duplicate-entry", id: "a" });
    for (const pipeline of ["startDeletePages", "startUpdatePages", "startPublishPages"]) {
      expect(await refusal(pipeline, { kind: "entries", entries: [{ id: "a", updatedAt: at }, { id: "b" }] }), pipeline).toEqual({ status: 400, reason: "version-missing", id: "b" });
    }
    expect(await refusal("startMoveMedias", { kind: "entries", entries: [{ id: "a" }] })).toEqual({ status: 400, reason: "folder-missing" });
    expect(await site.run("startPublishPages", "owner", { body: { selection: entries("a") } })).toMatchObject({ status: 400, details: { problems: [{ path: "$.requestKey" }] } });
    expect(await site.jobRows()).toEqual([]);
  });

  it("runs an entry only for an event of its job", async () => {
    const site = await bootSite();
    const { id } = await site.start("startPublishPages", "owner", await site.addPages(["One"]));
    await site.until("owner", id, "finished");
    const [entry] = await site.entryRows(id);
    const payload = { jobId: id, entry: entry?.id, generation: entry?.generation };
    const event = { kind: "event" as const, name: "bulk.bulkPublishPage.scheduled" };
    expect(await site.kestrel.run("bulkPublishPage", { trigger: { kind: "http", name: "test" }, payload })).toMatchObject({ status: 403 });
    expect(await site.kestrel.run("bulkPublishPage", { trigger: { kind: "event", name: "page.updated" }, payload })).toMatchObject({ status: 403 });
    expect(await site.kestrel.run("bulkPublishPage", { trigger: event, payload: { jobId: id } })).toMatchObject({ status: 403 });
    expect(await site.kestrel.run("bulkPublishPage", { trigger: event, payload })).toMatchObject({ status: 200, result: {} });
    expect((await site.entryRows(id))[0]?.attempts).toBe(1);
  });
});
