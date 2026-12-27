import { afterEach, describe, expect, it, vi } from "vitest";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { failure } from "@michaelthielemann/kestrel/errors";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { bootSite, stopSites, type Site } from "./__fixtures__/site.ts";

afterEach(stopSites);

const busy = () => failure("TRANSIENT", "the store is busy");
const statuses = (site: Site, pages: ReadonlyArray<{ id: string }>): Promise<unknown[]> =>
  Promise.all(pages.map(async ({ id }) => (await site.page(id))?.status));

describe.each(["direct", "queue"] as const)("a bulk job with events-%s", (delivery) => {
  it("answers at once and publishes every entry in the background, with the event and the audit entry of the single action once each", async () => {
    const site = await bootSite({ delivery });
    const pages = await site.addPages(["One", "Two", "Three"]);
    const started = await site.start("startPublishPages", "owner", pages);
    expect(started).toEqual({
      id: expect.any(String) as unknown,
      action: "publish",
      collection: "pages",
      total: 3,
      done: 0,
      failed: 0,
      open: 3,
      retryable: 0,
      state: "running",
      body: {},
      query: {},
    });
    const job = await site.until("owner", started.id, "finished");
    expect(job).toMatchObject({
      done: 3,
      failed: 0,
      open: 0,
      failures: { items: [], total: 0 },
      left: { items: [], total: 0 },
      expiresAt: expect.any(Number) as unknown,
    });
    expect(await statuses(site, pages)).toEqual(["published", "published", "published"]);
    await expect.poll(() => site.audited()).toHaveLength(3);
    expect(new Set(await site.audited())).toEqual(new Set(pages.map(({ id }) => `page.updated ${id}`)));
    expect(site.delivered.map(({ name }) => name)).toEqual(["page.updated", "page.updated", "page.updated"]);
  });

  it("lets the server answer between two entries with events-direct and events-queue alike", async () => {
    const site = await bootSite({ delivery });
    const pages = await site.addPages(["One", "Two", "Three", "Four", "Five", "Six"]);
    let ran = 0;
    site.hooks.before = () => {
      ran += 1;
      return undefined;
    };
    let clock = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 1000));
    let seen = 0;
    let most = 0;
    let watching = true;
    const watch = (): void => {
      most = Math.max(most, ran - seen);
      seen = ran;
      if (watching) setImmediate(watch);
    };
    setImmediate(watch);
    try {
      const { id } = await site.start("startPublishPages", "owner", pages);
      await site.until("owner", id, "finished");
    } finally {
      watching = false;
      now.mockRestore();
    }
    most = Math.max(most, ran - seen);
    expect(ran).toBe(6);
    expect(most).toBe(1);
  });

  it("passes the body of the action to every entry", async () => {
    const site = await bootSite({ delivery });
    const pages = await site.addPages(["One", "Two"]);
    const { id } = await site.start("startUpdatePages", "owner", pages, { body: { title: "Renamed" } });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await Promise.all(pages.map(async (page) => (await site.page(page.id))?.title))).toEqual([
      "Renamed",
      "Renamed",
    ]);
  });

  it("names per entry what cleaning took out of a text of the body, and no other entry", async () => {
    const saved = (pipelines: PipelineDefinition[]) =>
      pipelines.map((one) =>
        one.name === "updatePage"
          ? definePipeline({
              ...one,
              steps: one.steps.flatMap((step) => (step === "test.hook:before" ? ["test.clean:title", step] : [step])),
            })
          : one,
      );
    const site = await bootSite({ delivery, saved });
    const [first, refused, last] = await site.addPages(["One", "Two", "Three"]);
    site.hooks.before = (id) => (id === refused?.id ? failure("VALIDATION", "the test refuses this run") : undefined);
    const { id } = await site.start("startUpdatePages", "owner", [first!, refused!, last!], {
      body: { title: "Renamed<script>" },
    });
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 2, failed: 1 });
    const _corrected = {
      corrections: [
        {
          path: "/title",
          changes: ["disallowed-markup"],
          markup: { removed: [{ element: "script", count: 1 }], total: 1 },
        },
      ],
      total: 1,
    };
    expect(job.corrected).toStrictEqual({
      items: [
        { id: first?.id, _corrected },
        { id: last?.id, _corrected },
      ],
      total: 2,
    });
    expect((await site.page(first?.id ?? ""))?.title).toBe("Renamed");
    const plain = await site.start("startUpdatePages", "owner", await site.addPages(["Four"]), {
      body: { title: "Renamed" },
    });
    const plainly = await site.until("owner", plain.id, "finished");
    expect(plainly.corrected).toEqual({ items: [], total: 0 });
    expect(plainly).not.toHaveProperty("restored");
  });

  it("shows the starter the body and the query of the action in every answer about the job, with the fields the action sets", async () => {
    const site = await bootSite({
      delivery,
      bulk: { raiseAhead: 1 },
      starts: { startSetting: "bulkUpdatePage?action=rename&set.title=Renamed" },
    });
    const pages = await site.addPages(["One", "Two"]);
    const answers: object[] = [];
    const started = await site.start("startSetting", "owner", pages, {
      body: { locale: "en" },
      query: { confirmed: "true" },
    });
    site.hooks.after = async () => {
      if (answers.length === 0)
        answers.push(await site.answered("cancelBulkJob", "owner", { params: { id: started.id } }));
    };
    answers.push(await site.until("owner", started.id, "cancelled"));
    answers.push(await site.answered("retryBulkJob", "owner", { params: { id: started.id } }));
    answers.push(await site.until("owner", started.id, "finished"));
    const { items } = await site.answered<{ items: object[] }>("bulkJobs", "owner");
    const jobs = [started, ...answers, ...items];
    expect(jobs).toHaveLength(6);
    for (const job of jobs)
      expect(job).toMatchObject({
        action: "rename",
        body: { title: "Renamed", locale: "en" },
        query: { confirmed: "true" },
      });
  });

  it("leaves an entry alone that changed since it was selected, deletes the others, and says so as the single action does", async () => {
    const site = await bootSite({ delivery });
    const [stale, other] = await site.addPages(["Stale", "Other"]);
    if (stale === undefined || other === undefined) throw new Error("two pages");
    await site.answered("updatePage", "owner", {
      params: { id: stale.id },
      body: { title: "Changed meanwhile" },
      query: { expectedUpdatedAt: String(stale.updatedAt) },
    });
    const single = await site.run("updatePage", "owner", {
      params: { id: stale.id },
      body: { title: "Mine" },
      query: { expectedUpdatedAt: String(stale.updatedAt) },
    });
    expect(single).toMatchObject({ status: 409, details: { reason: "stale" } });
    const { id } = await site.start("startDeletePages", "owner", [stale, other]);
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({
      done: 1,
      failed: 1,
      retryable: 0,
      failures: { items: [{ id: stale.id, code: "CONFLICT", details: single.details, retryable: false }] },
    });
    expect(await site.page(stale.id)).toMatchObject({ title: "Changed meanwhile" });
    expect(await site.page(other.id)).toBeNull();
  });

  it("reports a refused entry with the code, the message, the step and the details the single action answers", async () => {
    const site = await bootSite({ delivery });
    const [target] = await site.addPages(["Target"]);
    if (target === undefined) throw new Error("a page");
    await site.addPages(["Refers"], { parent: target.id });
    const single = await site.run("deletePage", "owner", { params: { id: target.id } });
    const { id } = await site.start("startDeletePages", "owner", [target]);
    const job = await site.until("owner", id, "finished");
    expect(single).toMatchObject({ status: 409, step: "references.guard:pages" });
    expect(job.failures.items).toEqual([
      {
        id: target.id,
        code: single.code,
        message: single.error,
        step: single.step,
        details: single.details,
        retryable: false,
        fix: "select the entry anew, so that the delete is asked for with the present number, or delete it on its own",
      },
    ]);
    expect(job.failures.items[0]).not.toHaveProperty("written");
    expect((await site.entryRows(id))[0]?.attempts).toBe(1);
  });

  it("deletes a used entry with the consent the request names for it, and leaves one that more documents use by then", async () => {
    const site = await bootSite({ delivery });
    const [used, busier] = await site.addPages(["Used", "Busier"]);
    if (used === undefined || busier === undefined) throw new Error("two pages");
    await site.addPages(["Refers"], { parent: used.id });
    await site.addPages(["Refers", "Refers too"], { parent: busier.id });
    const { id } = await site.start("startDeletePages", "owner", [
      { ...used, breakReferences: 1 },
      { ...busier, breakReferences: 1 },
    ]);
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({
      done: 1,
      failed: 1,
      failures: { items: [{ id: busier.id, details: { reason: "referenced", total: 2 } }] },
    });
    expect(await site.page(used.id)).toBeNull();
    expect(await site.page(busier.id)).not.toBeNull();
  });

  it("shows a failure that was stored without its step", async () => {
    const site = await bootSite({ delivery });
    const { id } = await site.start("startPublishPages", "owner", await site.addPages(["One"]));
    await site.until("owner", id, "finished");
    const failed = { code: "CONFLICT", message: "changed since it was read" };
    expectOk(
      await site.kestrel.contracts
        .get(PERSISTENCE)
        .updateMany("bulk_entries", { jobId: id }, { state: "failed", failure: failed }),
    );
    expect((await site.job("owner", id)).failures.items).toEqual([
      { id: expect.any(String) as unknown, ...failed, retryable: false },
    ]);
  });

  it("deletes documents that refer to each other whatever order they were selected in", async () => {
    const site = await bootSite({ delivery });
    const [root] = await site.addPages(["Root"]);
    const [child] = await site.addPages(["Child"], { parent: root?.id });
    const [leaf] = await site.addPages(["Leaf"], { parent: child?.id });
    const [alone] = await site.addPages(["Alone"]);
    const pages = [root, child, leaf, alone].flatMap((page) => (page === undefined ? [] : [page]));
    const { id } = await site.start("startDeletePages", "owner", pages);
    expect(await site.until("owner", id, "finished")).toMatchObject({ total: 4, done: 4, failed: 0 });
    expect(await Promise.all(pages.map((page) => site.page(page.id)))).toEqual([null, null, null, null]);
  });

  it("goes on through a chain of documents when a step failed behind the delete of one of them", async () => {
    const site = await bootSite({ delivery });
    const [root] = await site.addPages(["Root"]);
    const [child] = await site.addPages(["Child"], { parent: root?.id });
    const [leaf] = await site.addPages(["Leaf"], { parent: child?.id });
    const pages = [root, child, leaf].flatMap((page) => (page === undefined ? [] : [page]));
    site.hooks.after = (entry) => (entry === leaf?.id ? failure("INTERNAL", "the relay is broken") : undefined);
    const { id } = await site.start("startDeletePages", "owner", pages);
    const job = await site.until("owner", id, "finished");
    expect(job.failures.items.map((failed) => failed.id)).toEqual([leaf?.id]);
    expect(job).toMatchObject({ done: 2, failed: 1 });
    expect(await Promise.all(pages.map((page) => site.page(page.id)))).toEqual([null, null, null]);
  });

  it("ends with a failure for each document of a circle, which no order could delete", async () => {
    const site = await bootSite({ delivery });
    const [first] = await site.addPages(["First"]);
    const [second] = await site.addPages(["Second"], { parent: first?.id });
    if (first === undefined || second === undefined) throw new Error("two pages");
    const { updatedAt } = await site.answered("updatePage", "owner", {
      params: { id: first.id },
      body: { parent: second.id },
      query: { expectedUpdatedAt: String(first.updatedAt) },
    });
    const { id } = await site.start("startDeletePages", "owner", [
      { id: first.id, updatedAt: Number(updatedAt) },
      second,
    ]);
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 0, failed: 2 });
    expect(job.failures.items.map((failed) => failed.code)).toEqual(["CONFLICT", "CONFLICT"]);
  });

  it("starts no further entry once it is cancelled, keeps what was done and goes on with the rest on a retry", async () => {
    const site = await bootSite({ delivery, bulk: { raiseAhead: 1 } });
    const pages = await site.addPages(["One", "Two", "Three"]);
    const { id } = await site.start("startPublishPages", "owner", pages);
    let cancelled = false;
    site.hooks.after = async () => {
      if (cancelled) return;
      cancelled = true;
      expect(await site.answered("cancelBulkJob", "owner", { params: { id } })).toMatchObject({ state: "cancelling" });
      expect(await site.answered("cancelBulkJob", "owner", { params: { id } })).toMatchObject({ state: "cancelling" });
    };
    const job = await site.until("owner", id, "cancelled");
    expect(job).toMatchObject({
      done: 1,
      failed: 0,
      open: 2,
      left: { items: [pages[1]?.id, pages[2]?.id], total: 2 },
      expiresAt: expect.any(Number) as unknown,
    });
    expect(await statuses(site, pages)).toEqual(["published", "draft", "draft"]);
    expect(await site.run("cancelBulkJob", "owner", { params: { id } })).toMatchObject({
      status: 409,
      details: { reason: "ended", state: "cancelled" },
    });
    const again = await site.answered("retryBulkJob", "owner", { params: { id } });
    expect(again).toMatchObject({ state: "running", done: 1, open: 2 });
    expect(again).not.toHaveProperty("expiresAt");
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 3, open: 0 });
    expect(await statuses(site, pages)).toEqual(["published", "published", "published"]);
  });

  it("runs no entry in vain once the job is cancelled", async () => {
    const site = await bootSite({ delivery: "direct" });
    const pages = await site.addPages(["One", "Two", "Three"]);
    const { id } = await site.start("startPublishPages", "owner", pages);
    const runs: string[] = [];
    site.kestrel.observe({
      runEnd: ({ pipeline }) => (pipeline === "bulkPublishPage" ? runs.push(pipeline) : undefined),
    });
    site.hooks.after = async () => {
      await site.answered("cancelBulkJob", "owner", { params: { id } });
    };
    await site.until("owner", id, "cancelled");
    expect(runs).toHaveLength(1);
  });

  it("refuses an entry stored without the version its action compares, and leaves the document as it is", async () => {
    const site = await bootSite({ delivery, bulk: { raiseAhead: 1 } });
    const pages = await site.addPages(["One", "Two"]);
    site.hooks.before = async (entry) => {
      if (entry === pages[0]?.id)
        await site.kestrel.contracts
          .get(PERSISTENCE)
          .updateMany("bulk_entries", { targetId: pages[1]?.id }, { version: null });
    };
    const { id } = await site.start("startPublishPages", "owner", pages);
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 1, failed: 1, retryable: 0 });
    expect(job.failures.items).toEqual([
      {
        id: pages[1]?.id,
        code: "VALIDATION",
        message: expect.stringContaining("without the updatedAt") as unknown,
        details: { reason: "version-missing" },
        fix: expect.stringContaining("start the action again") as unknown,
        retryable: false,
      },
    ]);
    expect(await statuses(site, pages)).toEqual(["published", "draft"]);
  });

  it("tries an entry that fails for a passing reason three times, then lists it as one to try again", async () => {
    const site = await bootSite({ delivery });
    const pages = await site.addPages(["Busy", "Fine"]);
    let tries = 0;
    let isBusy = true;
    site.hooks.before = (entry) => {
      if (entry !== pages[0]?.id || !isBusy) return undefined;
      tries += 1;
      return busy();
    };
    const { id } = await site.start("startPublishPages", "owner", pages);
    const job = await site.until("owner", id, "finished");
    expect(tries).toBe(3);
    expect(job.failures.items[0]).not.toHaveProperty("written");
    expect(job).toMatchObject({
      done: 1,
      failed: 1,
      retryable: 1,
      failures: {
        items: [
          {
            id: pages[0]?.id,
            code: "TRANSIENT",
            message: "the store is busy",
            step: "test.hook:before",
            retryable: true,
            runId: expect.any(String) as unknown,
          },
        ],
      },
    });
    isBusy = false;
    expect(await site.answered("retryBulkJob", "owner", { params: { id } })).toMatchObject({
      state: "running",
      failed: 0,
      open: 1,
    });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await site.run("retryBulkJob", "owner", { params: { id } })).toMatchObject({
      status: 409,
      details: { reason: "nothing-to-retry" },
    });
  });

  it("reports a step that failed behind the write as the single action does, says that the change is stored and does not make it again", async () => {
    const site = await bootSite({ delivery });
    const pages = await site.addPages(["Written"]);
    let writes = 0;
    site.hooks.after = () => {
      writes += 1;
      return busy();
    };
    const { id } = await site.start("startPublishPages", "owner", pages);
    const job = await site.until("owner", id, "finished");
    expect(job.failures.items).toEqual([
      {
        id: pages[0]?.id,
        code: "TRANSIENT",
        message: "the store is busy",
        step: "test.hook:after",
        fix: expect.stringContaining("the change is stored") as unknown,
        retryable: false,
        written: true,
        runId: expect.any(String) as unknown,
      },
    ]);
    expect(job).toMatchObject({ done: 0, failed: 1, retryable: 0 });
    expect(writes).toBe(1);
    expect(await statuses(site, pages)).toEqual(["published"]);
    expect(await site.run("retryBulkJob", "owner", { params: { id } })).toMatchObject({
      status: 409,
      details: { reason: "nothing-to-retry" },
    });
  });

  it("moves every job under way on in one pass, however many there are", async () => {
    const site = await bootSite({ delivery: "direct", bulk: { maxOpenJobs: 30, maxAttempts: 20 } });
    const pages = await site.addPages(Array.from({ length: 25 }, (_, index) => `Page ${index}`));
    let isBusy = true;
    site.hooks.before = () => (isBusy ? busy() : undefined);
    for (const page of pages) await site.start("startPublishPages", "owner", [page]);
    const attempts = async () =>
      Promise.all((await site.jobRows()).map(async ({ id }) => (await site.entryRows(id))[0]?.attempts));
    await expect.poll(attempts).toEqual(pages.map(() => 1));
    await site.advance();
    expect(await attempts()).toEqual(pages.map(() => 2));
    isBusy = false;
    await site.advance();
    expect(new Set((await site.jobRows()).map((job) => job.phase))).toEqual(new Set(["finished"]));
  });

  it("tells the user who started it, and names nobody, when a job ends with failures", async () => {
    const site = await bootSite({ delivery });
    const [published] = await site.addPages(["Published"]);
    if (published === undefined) throw new Error("a page");
    const { updatedAt } = await site.answered("publishPage", "owner", { params: { id: published.id } });
    const { id } = await site.start("startPublishPages", "owner", [{ id: published.id, updatedAt: Number(updatedAt) }]);
    await site.until("owner", id, "finished");
    const finished = () => site.delivered.filter(({ name }) => name === "bulk.finished").map(({ data }) => data);
    await expect.poll(finished).toHaveLength(1);
    const [job] = await site.jobRows();
    expect(finished()).toEqual([
      {
        eventId: expect.any(String) as unknown,
        event: "bulk.finished",
        at: expect.any(Number) as unknown,
        jobId: id,
        userId: job?.userId,
        action: "publish",
        collection: "pages",
        state: "finished",
        failed: 1,
      },
    ]);
  });
});
