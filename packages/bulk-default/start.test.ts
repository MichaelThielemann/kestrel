import { afterEach, describe, expect, it } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { WORKFLOW } from "@michaelthielemann/kestrel-contracts/workflow";
import { bootSite, stopSites, type Site } from "./__fixtures__/site.ts";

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
    expect(await site.start("startPublishPages", "owner", pages, { requestKey: "cut short" })).toMatchObject({
      id,
      open: 1,
    });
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
    const started = await site.run("startPublishPages", "ada", {
      body: { requestKey: "key", selection: { kind: "entries", entries: pages } },
    });
    expect(started).toMatchObject({ status: 409, details: { reason: "removed-meanwhile" } });
    expect([expectOk(await db.count("bulk_jobs", {})), expectOk(await db.count("bulk_entries", {}))]).toEqual([0, 0]);
  });

  it("refuses the key of another job, and takes the same key from another user", async () => {
    const site = await bootSite();
    await site.addUser("ada", ["editor"]);
    const [one, two] = await site.addPages(["One", "Two"]);
    if (one === undefined || two === undefined) throw new Error("two pages");
    const first = await site.start("startPublishPages", "owner", [one], { requestKey: "key" });
    const body = (entry: { id: string; updatedAt: number }) => ({
      requestKey: "key",
      selection: { kind: "entries", entries: [entry] },
    });
    expect(await site.run("startPublishPages", "owner", { body: body(two) })).toMatchObject({
      status: 409,
      details: { reason: "request-key-used" },
    });
    expect(await site.run("startUnpublishPages", "owner", { body: body(one) })).toMatchObject({
      status: 409,
      details: { reason: "request-key-used" },
    });
    expect((await site.start("startPublishPages", "ada", [two], { requestKey: "key" })).id).not.toBe(first.id);
  });

  it("allows as many jobs under way per account as the site says, also when they start at the same time", async () => {
    const site = await bootSite({ bulk: { maxOpenJobs: 2 } });
    const pages = await site.addPages(["One", "Two", "Three", "Four"]);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    site.hooks.before = () => held;
    const starts = await Promise.all(
      pages.map((page, index) =>
        site.run("startPublishPages", "owner", {
          body: { requestKey: `at once ${index}`, selection: { kind: "entries", entries: [page] } },
        }),
      ),
    );
    expect(starts.map((started) => started.status).sort()).toEqual([200, 200, 409, 409]);
    expect(starts.find((started) => started.status === 409)).toMatchObject({
      details: { reason: "too-many-jobs", max: 2 },
    });
    await site.addUser("ada", ["editor"]);
    expect(await site.start("startPublishPages", "ada", [pages[0] ?? { id: "" }])).toMatchObject({ state: "running" });
    release();
    await expect.poll(async () => (await site.jobRows()).every((job) => job.phase === "finished")).toBe(true);
    expect(await site.start("startPublishPages", "owner", [pages[3] ?? { id: "" }])).toMatchObject({
      state: "running",
    });
  });

  it("refuses a selection it cannot run, each cause with a reason of its own, and stores nothing", async () => {
    const site = await bootSite({ bulk: { maxEntries: 2 } });
    const at = 1;
    const refusal = async (pipeline: string, selection: Record<string, unknown>, body?: Record<string, unknown>) => {
      const { status, details } = await site.run(pipeline, "owner", {
        body: { requestKey: "key", selection, ...(body === undefined ? {} : { body }) },
      });
      return { status, ...details };
    };
    const entries = (...ids: string[]) => ({ kind: "entries", entries: ids.map((id) => ({ id, updatedAt: at })) });
    expect(await refusal("startPublishPages", { kind: "query" })).toEqual({
      status: 400,
      reason: "selection-kind",
      kind: "query",
    });
    expect(await refusal("startPublishPages", { kind: "entries" })).toEqual({ status: 400, reason: "no-entries" });
    expect(await refusal("startPublishPages", entries("a", "b", "c"))).toEqual({
      status: 400,
      reason: "too-many-entries",
      max: 2,
      count: 3,
    });
    expect(await refusal("startPublishPages", entries("a", "a"))).toEqual({
      status: 400,
      reason: "duplicate-entry",
      id: "a",
    });
    for (const pipeline of ["startDeletePages", "startUpdatePages", "startPublishPages", "startMoveMedias"]) {
      expect(
        await refusal(pipeline, { kind: "entries", entries: [{ id: "a", updatedAt: at }, { id: "b" }] }),
        pipeline,
      ).toEqual({ status: 400, reason: "version-missing", id: "b" });
    }
    expect(await refusal("startMoveMedias", entries("a"))).toEqual({ status: 400, reason: "folder-missing" });
    expect(await site.run("startPublishPages", "owner", { body: { selection: entries("a") } })).toMatchObject({
      status: 400,
      details: { problems: [{ path: "$.requestKey" }] },
    });
    expect(await site.jobRows()).toEqual([]);
  });

  it("refuses a comment the transition does not take before any entry runs, and takes an empty one", async () => {
    const site = await bootSite();
    const pages = await site.addPages(["One", "Two"]);
    const starting = (comment: string | null) =>
      site.run("startPublishPages", "owner", {
        body: { requestKey: "key", selection: { kind: "entries", entries: pages }, body: { comment } },
      });
    for (const comment of ["Autumn", " "]) {
      expect(await starting(comment), JSON.stringify(comment)).toMatchObject({
        status: 400,
        error:
          'bulk/default: the body holds a comment, and the transition "publish" the action runs on "pages" takes none, so every entry would be refused',
        details: { reason: "comment-not-taken", transition: "publish" },
      });
    }
    expect(await site.jobRows()).toEqual([]);
    const { id } = await site.start("startPublishPages", "owner", pages, { body: { comment: "" } });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
  });

  it("runs every entry with a comment the transition takes", async () => {
    const site = await bootSite({
      workflow: {
        template: "default",
        transitions: { publish: { from: "draft", to: "published", schedulable: true, comment: "optional" } },
      },
    });
    const pages = await site.addPages(["One"]);
    const { id } = await site.start("startPublishPages", "owner", pages, { body: { comment: " Autumn " } });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    const history = expectOk(
      await site.kestrel.contracts
        .get(WORKFLOW)
        .history({ collection: "pages", documentId: pages[0]?.id ?? "", locale: "en" }),
    );
    expect(history.items.map(({ transition, comment }) => [transition, comment])).toEqual([["publish", " Autumn "]]);
  });

  describe("by an action that sets fields of the body itself", () => {
    const starts = {
      startRename: "bulkUpdatePage?action=rename&set.title=Autumn%20%26%20winter",
      startOtherRename: "bulkUpdatePage?action=rename&set.title=Spring",
      startArchive: "bulkMoveMedia?action=archive&set.folder=archive",
    };
    const title = "Autumn & winter";
    const titles = async (site: Site, pages: ReadonlyArray<{ id: string }>): Promise<unknown[]> =>
      Promise.all(pages.map(async ({ id }) => (await site.page(id))?.title));

    it("runs every entry with them, whether the request leaves them out or names the same value", async () => {
      const site = await bootSite({ starts });
      const pages = await site.addPages(["One", "Two"]);
      const { id } = await site.start("startRename", "owner", pages, { requestKey: "key" });
      expect((await site.start("startRename", "owner", pages, { requestKey: "key", body: { title } })).id).toBe(id);
      expect(await site.until("owner", id, "finished")).toMatchObject({ action: "rename", done: 2, failed: 0 });
      expect(await titles(site, pages)).toEqual([title, title]);
      const medium = await site.addMedia("one.pdf");
      const moved = await site.start("startArchive", "owner", await site.listed([medium]));
      expect(await site.until("owner", moved.id, "finished")).toMatchObject({ done: 1 });
      expect(await site.folder(medium)).toBe("archive");
    });

    it("keeps the other fields of the request, and takes a repeat for the same start that also names the value set", async () => {
      const site = await bootSite({ starts });
      const pages = await site.addPages(["One"]);
      const [parent] = await site.addPages(["Parent"]);
      const { id } = await site.start("startRename", "owner", pages, {
        requestKey: "key",
        body: { parent: parent?.id },
      });
      expect(
        (await site.start("startRename", "owner", pages, { requestKey: "key", body: { parent: parent?.id, title } }))
          .id,
      ).toBe(id);
      await site.until("owner", id, "finished");
      expect(await site.page(pages[0]?.id ?? "")).toMatchObject({ title, parent: parent?.id });
    });

    it("refuses another value for one of them and stores nothing", async () => {
      const site = await bootSite({ starts });
      const [page] = await site.addPages(["One"]);
      const refused = async (body: Record<string, unknown>) =>
        site.run("startRename", "owner", {
          body: { requestKey: "key", selection: { kind: "entries", entries: [page] }, body },
        });
      for (const other of ["Winter", null]) {
        expect(await refused({ title: other })).toMatchObject({
          status: 400,
          details: { reason: "body-fixed", field: "title", value: title },
          error: expect.stringContaining(
            'names "title" with another value than "Autumn & winter", which the action sets',
          ) as unknown,
        });
      }
      expect(await site.jobRows()).toEqual([]);
    });

    it.each([
      ["dropUndeclared", "1", "undeclared-consent"],
      ["omitFields", "teaser", "omit-consent"],
      ["breakReferences", "1", "reference-consent"],
      ["breakAddresses", "1", "reference-consent"],
    ])("takes no %s for all entries, since each one holds other parts", async (name, value, reason) => {
      const site = await bootSite({ starts });
      const [page] = await site.addPages(["One"]);
      const refused = await site.run("startRename", "owner", {
        body: {
          requestKey: "key",
          selection: { kind: "entries", entries: [page] },
          body: {},
          query: { [name]: value },
        },
      });
      expect(refused).toMatchObject({
        status: 400,
        details: { reason },
        error: expect.stringContaining(`the query names ${name}`) as unknown,
      });
      expect(await site.jobRows()).toEqual([]);
    });

    it("tells two starts apart that set another value", async () => {
      const site = await bootSite({ starts });
      const pages = await site.addPages(["One"]);
      await site.start("startRename", "owner", pages, { requestKey: "key" });
      expect(
        await site.run("startOtherRename", "owner", {
          body: { requestKey: "key", selection: { kind: "entries", entries: pages } },
        }),
      ).toMatchObject({ status: 409, details: { reason: "request-key-used" } });
    });

    it("runs an entry that is tried again with the same ones", async () => {
      const site = await bootSite({ starts, bulk: { maxAttempts: 1 } });
      const pages = await site.addPages(["One"]);
      site.hooks.before = () => failure("TRANSIENT", "the index is busy");
      const { id } = await site.start("startRename", "owner", pages);
      expect(await site.until("owner", id, "finished")).toMatchObject({ failed: 1, retryable: 1 });
      delete site.hooks.before;
      await site.answered("retryBulkJob", "owner", { params: { id } });
      expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
      expect(await titles(site, pages)).toEqual([title]);
    });
  });

  it("requires the version for a delete whose single action compares it only when it is sent, and compares it", async () => {
    const site = await bootSite({
      saved: (pipelines) =>
        pipelines.map((pipeline) =>
          pipeline.name === "deletePage"
            ? {
                ...pipeline,
                steps: pipeline.steps.map((step) =>
                  typeof step === "string" ? step : { atomic: ["content.expect:pages?optional", ...step.atomic] },
                ),
              }
            : pipeline,
        ),
    });
    const [alone, stale] = await site.addPages(["Alone", "Stale"]);
    if (alone === undefined || stale === undefined) throw new Error("two pages");
    await site.answered("deletePage", "owner", { params: { id: alone.id } });
    expect(
      await site.run("startDeletePages", "owner", {
        body: { requestKey: "key", selection: { kind: "entries", entries: [{ id: stale.id }] } },
      }),
    ).toMatchObject({ status: 400, details: { reason: "version-missing" } });
    await site.answered("updatePage", "owner", {
      params: { id: stale.id },
      body: { title: "Changed" },
      query: { expectedUpdatedAt: String(stale.updatedAt) },
    });
    const { id } = await site.start("startDeletePages", "owner", [stale]);
    expect((await site.until("owner", id, "finished")).failures.items).toMatchObject([
      { id: stale.id, code: "CONFLICT", step: "content.expect:pages", details: { reason: "stale" } },
    ]);
    expect(await site.page(stale.id)).toMatchObject({ title: "Changed" });
  });

  it("runs an entry only for an event of its job", async () => {
    const site = await bootSite();
    const { id } = await site.start("startPublishPages", "owner", await site.addPages(["One"]));
    await site.until("owner", id, "finished");
    const [entry] = await site.entryRows(id);
    const payload = { jobId: id, entry: entry?.id, generation: entry?.generation };
    const event = { kind: "event" as const, name: "bulk.bulkPublishPage.scheduled" };
    expect(
      await site.kestrel.run("bulkPublishPage", { trigger: { kind: "http", name: "test" }, payload }),
    ).toMatchObject({ status: 403 });
    expect(
      await site.kestrel.run("bulkPublishPage", { trigger: { kind: "event", name: "page.updated" }, payload }),
    ).toMatchObject({ status: 403 });
    expect(await site.kestrel.run("bulkPublishPage", { trigger: event, payload: { jobId: id } })).toMatchObject({
      status: 403,
    });
    expect(await site.kestrel.run("bulkPublishPage", { trigger: event, payload })).toMatchObject({
      status: 200,
      result: {},
    });
    expect((await site.entryRows(id))[0]?.attempts).toBe(1);
  });
});
