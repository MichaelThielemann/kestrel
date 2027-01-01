import { afterEach, describe, expect, it } from "vitest";
import type { PipelineDefinition, PipelineEntry } from "@michaelthielemann/kestrel/definePipeline";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err } from "@michaelthielemann/kestrel/result";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { bootSite, endsAt, ROUTES, server, stopSites, type Site } from "./__fixtures__/site.ts";

afterEach(stopSites);

const statuses = (site: Site, pages: ReadonlyArray<{ id: string }>): Promise<unknown[]> =>
  Promise.all(pages.map(async ({ id }) => (await site.page(id))?.status));

const lostBehindTheWrite = (id: string | undefined, steps: readonly string[], fix: string) => ({
  id,
  code: "TRANSIENT",
  message: expect.stringContaining(
    `the change is stored, and its run ended before it reported an outcome, as when the server ends during it; whether ${steps.join(", ")} ran is not known`,
  ) as unknown,
  details: { reason: "written-before-lost-outcome", steps },
  fix: expect.stringContaining(fix) as unknown,
  retryable: false,
  written: true,
});
const SAVE_AGAIN = "save the entry once more";

describe.each(["direct", "queue"] as const)("a bulk job and the end of the process with events-%s", (delivery) => {
  it("goes on after a restart, writes an entry only once whose write was stored, and reports that its event may be missing", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const pages = await first.addPages(["One", "Two", "Three"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "after", pages[1]?.id, boot);
    const written = await second.page(pages[1]?.id ?? "");
    expect(written?.status).toBe("published");
    expect((await second.entryRows(id))[1]).toMatchObject({ state: "running", written: true });
    const job = await second.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 2, failed: 1, retryable: 0 });
    expect(job.failures.items).toEqual([lostBehindTheWrite(pages[1]?.id, ["events.emit:page.updated"], SAVE_AGAIN)]);
    expect((await second.page(pages[1]?.id ?? ""))?.updatedAt).toBe(written?.updatedAt);
    expect(await statuses(second, pages)).toEqual(["published", "published", "published"]);
    await expect
      .poll(async () => (await second.audited()).sort())
      .toEqual([pages[0], pages[2]].map((page) => `page.updated ${page?.id ?? ""}`).sort());
    await expect
      .poll(() => second.delivered.filter(({ name }) => name === "bulk.finished").map(({ data }) => data.failed))
      .toEqual([1]);
  });

  it("does not name an entry as left over whose write was stored, when the job is cancelled after its run was lost", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const pages = await first.addPages(["One", "Two"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "after", pages[0]?.id, boot);
    await second.answered("cancelBulkJob", "owner", { params: { id } });
    await second.age();
    const job = await second.until("owner", id, "cancelled");
    expect(job.left.items).not.toContain(pages[0]?.id);
    expect(job.failures.items).toEqual([lostBehindTheWrite(pages[0]?.id, ["events.emit:page.updated"], SAVE_AGAIN)]);
  });

  it("does not name a medium as left over that is gone, when the job is cancelled after its run was lost", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const media = [await first.addMedia("one.pdf"), await first.addMedia("two.pdf")];
    const { id } = await first.start("startDeleteMedias", "owner", await first.listed(media));
    const second = await endsAt(first, "after", media[0], boot);
    expect(await second.folder(media[0] ?? "")).toBeNull();
    await second.answered("cancelBulkJob", "owner", { params: { id } });
    await second.age();
    const job = await second.until("owner", id, "cancelled");
    expect(job.left.items).not.toContain(media[0]);
    expect(job.failures.items).toEqual([
      lostBehindTheWrite(media[0], ["events.emit:media.deleted"], "the medium itself is gone"),
    ]);
  });

  const storedAlt = async (site: Site, id: string): Promise<unknown> =>
    expectOk(await site.kestrel.contracts.get(PERSISTENCE).findOne("media_items", { id }))?.alt ?? null;
  const moveWithAlt = async (moment: "before" | "after", body: Record<string, unknown>) => {
    const boot = server({ delivery });
    const first = await boot();
    const media = [await first.addMedia("one.pdf"), await first.addMedia("two.pdf")];
    const { id } = await first.start("startMoveMedias", "owner", await first.listed(media), { body });
    return { id, media, second: await endsAt(first, moment, media[0], boot) };
  };

  it("does not call a change stored that was not written, when a move with a text is cancelled", async () => {
    const { id, media, second } = await moveWithAlt("before", { folder: "", alt: "Cover" });
    await second.answered("cancelBulkJob", "owner", { params: { id } });
    await second.age();
    const job = await second.until("owner", id, "cancelled");
    expect(JSON.stringify(await storedAlt(second, media[0] ?? ""))).not.toContain("Cover");
    expect(job.failures.items).toEqual([]);
    expect(job.left.items).toContain(media[0]);
  });

  it("writes the text of a move after a restart although the medium lies in the target folder already", async () => {
    const { id, media, second } = await moveWithAlt("before", { folder: "", alt: "Cover" });
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(JSON.stringify(await storedAlt(second, media[0] ?? ""))).toContain("Cover");
  });

  it("does not name a medium as left over that is moved, when the job is cancelled after its run was lost", async () => {
    const { id, media, second } = await moveWithAlt("after", { folder: "brochures" });
    await second.answered("cancelBulkJob", "owner", { params: { id } });
    await second.age();
    const job = await second.until("owner", id, "cancelled");
    expect(job.left.items).not.toContain(media[0]);
    expect(job.failures.items).toEqual([
      lostBehindTheWrite(media[0], ["events.emit:media.updated"], "save the medium once more"),
    ]);
  });

  it("deletes the rest after a restart and reports the document deleted before it, whose event may be missing", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const pages = await first.addPages(["One", "Two"]);
    const { id } = await first.start("startDeletePages", "owner", pages);
    const second = await endsAt(first, "after", pages[0]?.id, boot);
    const job = await second.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 1, failed: 1, retryable: 0 });
    expect(job.failures.items).toEqual([
      lostBehindTheWrite(pages[0]?.id, ["events.emit:page.deleted"], "delivery.markAll:pages"),
    ]);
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

  it("says of an entry whose last run was lost behind the write that the change is stored", async () => {
    const boot = server({ delivery, bulk: { maxAttempts: 1 } });
    const first = await boot();
    const pages = await first.addPages(["One"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "after", pages[0]?.id, boot);
    const job = await second.until("owner", id, "finished");
    expect(job.failures.items).toEqual([lostBehindTheWrite(pages[0]?.id, ["events.emit:page.updated"], SAVE_AGAIN)]);
  });

  it("gives an entry up whose every run was lost, and says what is known of it", async () => {
    const boot = server({ delivery, bulk: { maxAttempts: 1 } });
    const first = await boot();
    const pages = await first.addPages(["One"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "before", pages[0]?.id, boot);
    const job = await second.until("owner", id, "finished");
    expect(job.failures.items).toEqual([
      {
        id: pages[0]?.id,
        code: "TRANSIENT",
        message: expect.stringMatching(/no run reported an outcome \(attempts: 1\).*nothing was written/) as unknown,
        details: { reason: "run-lost", attempts: 1 },
        fix: expect.stringContaining("try the entry again") as unknown,
        retryable: true,
      },
    ]);
    await second.answered("retryBulkJob", "owner", { params: { id } });
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
  });

  it.each([
    { pipeline: "startDeleteMedias", event: "media.deleted", body: {}, folder: null, fix: "the medium itself is gone" },
    {
      pipeline: "startMoveMedias",
      event: "media.updated",
      body: { folder: "brochures/2026" },
      folder: "brochures/2026",
      fix: "save the medium once more",
    },
    {
      pipeline: "startMoveMedias",
      event: "media.updated",
      body: { folder: " brochures " },
      folder: "brochures",
      fix: "save the medium once more",
    },
  ])(
    "carries an action on a medium out once and tells whether its event is certain ($event, $body)",
    async ({ pipeline, event, body, folder, fix }) => {
      for (const moment of ["after", "end"] as const) {
        const boot = server({ delivery });
        const first = await boot();
        const media = [await first.addMedia("one.pdf"), await first.addMedia("two.pdf")];
        const { id } = await first.start(pipeline, "owner", await first.listed(media), { body });
        const second = await endsAt(first, moment, media[0], boot);
        expect(await second.folder(media[0] ?? "")).toBe(folder);
        expect((await second.entryRows(id))[0]).toMatchObject({ state: "running", written: moment === "end" });
        const job = await second.until("owner", id, "finished");
        expect(job.failures.items).toEqual(
          moment === "end" ? [] : [lostBehindTheWrite(media[0], [`events.emit:${event}`], fix)],
        );
        expect(job).toMatchObject({ done: moment === "end" ? 2 : 1, retryable: 0 });
        expect(await second.folder(media[1] ?? "")).toBe(folder);
        const audited = moment === "end" ? media : [media[1]];
        await expect
          .poll(async () => (await second.audited()).sort())
          .toEqual(audited.map((medium) => `${event} ${medium ?? ""}`).sort());
        await second.stop();
      }
    },
  );

  it.each([
    {
      pipeline: "startDeleteMedias",
      source: "deleteMedia",
      event: "media.deleted",
      body: {},
      record: "bulk.recordWrite",
    },
    {
      pipeline: "startMoveMedias",
      source: "updateMedia",
      event: "media.updated",
      body: { folder: "brochures" },
      record: "bulk.recordCorrectedWrite",
    },
  ])(
    "does not repeat an action on a medium whose event was raised when only the record of it failed ($event)",
    async ({ pipeline, source, event, body, record }) => {
      for (const behind of [[], ["test.touch:index"]]) {
        const site = await bootSite({
          delivery,
          saved: (pipelines) =>
            pipelines.map((saved) =>
              saved.name === source ? { ...saved, steps: [...saved.steps, ...behind] } : saved,
            ),
        });
        const medium = await site.addMedia("one.pdf");
        const db = site.kestrel.contracts.get(PERSISTENCE);
        const updateMany = db.updateMany.bind(db);
        let refusals = 0;
        db.updateMany = async (collection, filter, patch) => {
          if (collection !== "bulk_entries" || filter.state !== "running" || patch.written !== true || refusals > 0)
            return updateMany(collection, filter, patch);
          refusals += 1;
          return err(failure("TRANSIENT", "the store is busy"));
        };
        const { id } = await site.start(pipeline, "owner", await site.listed([medium]), { body });
        const job = await site.until("owner", id, "finished");
        expect(refusals).toBe(1);
        expect(job.failures.items).toEqual(
          behind.length === 0
            ? []
            : [
                {
                  id: medium,
                  code: "TRANSIENT",
                  message: "the store is busy",
                  step: record,
                  fix: expect.stringMatching(/the change is stored.*test\.touch:index/) as unknown,
                  retryable: false,
                  written: true,
                  runId: expect.any(String) as unknown,
                },
              ],
        );
        expect(job).toMatchObject({ done: 1 - behind.length, retryable: 0 });
        expect((await site.entryRows(id))[0]?.attempts).toBe(1);
        await expect.poll(() => site.audited()).toEqual([`${event} ${medium}`]);
        await site.stop();
      }
    },
  );

  it.each([
    ["the job", 1],
    ["the user", 2],
  ])(
    "raises the event of a medium it has moved when %s repeats the entry after a step behind the move failed",
    async (_by, failing) => {
      const site = await bootSite({ delivery, bulk: { maxAttempts: 2 } });
      const medium = await site.addMedia("one.pdf");
      let failures = 0;
      site.hooks.after = () => {
        if (failures === failing) return undefined;
        failures += 1;
        return failure("TRANSIENT", "the index is busy");
      };
      const { id } = await site.start("startMoveMedias", "owner", await site.listed([medium]), {
        body: { folder: "/brochures/" },
      });
      const ended = await site.until("owner", id, "finished");
      if (failing === 2) {
        expect(ended).toMatchObject({ done: 0, failed: 1, retryable: 1 });
        expect(await site.audited()).toEqual([]);
        await site.answered("retryBulkJob", "owner", { params: { id } });
      }
      const job = await site.until("owner", id, "finished");
      expect(job.failures.items).toEqual([]);
      expect(job).toMatchObject({ done: 1, failed: 0 });
      expect(await site.folder(medium)).toBe("brochures");
      await expect.poll(() => site.audited()).toEqual([`media.updated ${medium}`]);
    },
  );

  it("names every step behind the action on a medium that may not have run", async () => {
    const saved = (pipelines: PipelineDefinition[]): PipelineDefinition[] =>
      pipelines.map((pipeline) =>
        pipeline.name === "deleteMedia"
          ? {
              ...pipeline,
              steps: [
                ...pipeline.steps.flatMap((step) =>
                  step === "events.emit:media.deleted" ? ["test.touch:variants", step] : [step],
                ),
                "test.touch:index",
              ],
            }
          : pipeline,
      );
    for (const [moment, steps] of [
      ["after", ["test.touch:variants", "events.emit:media.deleted", "test.touch:index"]],
      ["end", ["test.touch:index"]],
    ] as const) {
      const boot = server({ delivery, saved });
      const first = await boot();
      const medium = await first.addMedia("one.pdf");
      const { id } = await first.start("startDeleteMedias", "owner", [{ id: medium }]);
      const second = await endsAt(first, moment, medium, boot);
      const job = await second.until("owner", id, "finished");
      expect(job.failures.items).toEqual([lostBehindTheWrite(medium, steps, "the medium itself is gone")]);
      await second.stop();
    }
  });

  it("leaves out of the steps behind the action on a medium those the route says something else makes up for", async () => {
    const saved = (pipelines: PipelineDefinition[]): PipelineDefinition[] =>
      pipelines.map((pipeline) =>
        pipeline.name === "deleteMedia"
          ? { ...pipeline, steps: [...pipeline.steps, "events.relay", "test.touch:index"] }
          : pipeline,
      );
    const routes = ROUTES.map((route) =>
      route.pipeline === "bulkDeleteMedia" ? { ...route, madeUpFor: ["events.relay", "test.touch:index"] } : route,
    );
    for (const [moment, steps] of [
      ["after", ["events.emit:media.deleted"]],
      ["end", []],
    ] as const) {
      const boot = server({ delivery, saved, routes });
      const first = await boot();
      const medium = await first.addMedia("one.pdf");
      const { id } = await first.start("startDeleteMedias", "owner", [{ id: medium }]);
      const second = await endsAt(first, moment, medium, boot);
      const job = await second.until("owner", id, "finished");
      expect(job.failures.items).toEqual(
        steps.length === 0 ? [] : [lostBehindTheWrite(medium, steps, "the medium itself is gone")],
      );
      expect(job).toMatchObject({ done: 1 - steps.length });
      await second.stop();
    }
  });

  it("deletes a medium whose run was lost before its blobs were touched", async () => {
    const boot = server({ delivery });
    const first = await boot();
    const media = [await first.addMedia("one.pdf")];
    const { id } = await first.start(
      "startDeleteMedias",
      "owner",
      media.map((medium) => ({ id: medium })),
    );
    const second = await endsAt(first, "before", media[0], boot);
    expect(await second.folder(media[0] ?? "")).toBe("");
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await second.folder(media[0] ?? "")).toBeNull();
    await expect.poll(() => second.audited()).toEqual([`media.deleted ${media[0] ?? ""}`]);
  });
});

describe("a bulk job whose pipelines raise their event in the transaction of the write", () => {
  const inside = (steps: PipelineDefinition["steps"]): PipelineDefinition["steps"] =>
    steps.flatMap((step): PipelineEntry[] =>
      step === "events.emit:page.updated"
        ? []
        : typeof step === "string"
          ? [step]
          : [{ atomic: [...step.atomic, "events.emit:page.updated"] }],
    );
  const saved = (pipelines: PipelineDefinition[]): PipelineDefinition[] =>
    pipelines.map((pipeline) =>
      pipeline.name === "publishPage" ? { ...pipeline, steps: inside(pipeline.steps) } : pipeline,
    );

  it("counts an entry as done whose run was lost behind the write, since its event was stored with it", async () => {
    const boot = server({ delivery: "queue", saved });
    const first = await boot();
    const pages = await first.addPages(["One", "Two"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "after", pages[0]?.id, boot);
    expect(await second.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    await expect
      .poll(async () => (await second.audited()).sort())
      .toEqual(pages.map((page) => `page.updated ${page.id}`).sort());
  });

  describe("and has more steps behind it that write", () => {
    const composed = (pipelines: PipelineDefinition[]): PipelineDefinition[] =>
      saved(pipelines).map((pipeline) =>
        pipeline.name === "publishPage"
          ? { ...pipeline, steps: [...pipeline.steps, "test.touch:paths", "events.relay"] }
          : pipeline,
      );
    const lostWith = async (madeUpFor: string[]) => {
      const routes = ROUTES.map((route) => (route.pipeline === "bulkPublishPage" ? { ...route, madeUpFor } : route));
      const boot = server({ delivery: "queue", relayMs: 50, saved: composed, routes });
      const first = await boot();
      const pages = await first.addPages(["One", "Two"]);
      const { id } = await first.start("startPublishPages", "owner", pages);
      const second = await endsAt(first, "after", pages[0]?.id, boot);
      const job = await second.until("owner", id, "finished");
      await expect
        .poll(async () => (await second.audited()).sort())
        .toEqual(pages.map((page) => `page.updated ${page.id}`).sort());
      return { job, lost: pages[0]?.id };
    };

    it("counts an entry as done whose run was lost in front of them when the route says that something else makes up for each", async () => {
      const { job } = await lostWith(["test.touch:paths", "events.relay"]);
      expect(job.failures.items).toEqual([]);
      expect(job).toMatchObject({ done: 2, failed: 0 });
    });

    it("names those of them nothing makes up for", async () => {
      const { job, lost } = await lostWith(["events.relay"]);
      expect(job.failures.items).toEqual([lostBehindTheWrite(lost, ["test.touch:paths"], SAVE_AGAIN)]);
    });
  });

  it("is not booted where events are delivered at once and not stored", async () => {
    await expect(bootSite({ delivery: "direct", saved })).rejects.toThrow(/events\.emit/);
  });
});

describe("a bulk job on media", () => {
  it("reports a medium that was gone before the job reached it as the single action does", async () => {
    const site = await bootSite();
    const medium = await site.addMedia("one.pdf");
    const selected = await site.listed([medium]);
    await site.answered("deleteMedia", "owner", { params: { id: medium } });
    const single = await site.run("updateMedia", "owner", { params: { id: medium }, body: { folder: "brochures" } });
    const { id } = await site.start("startMoveMedias", "owner", selected, { body: { folder: "brochures" } });
    const job = await site.until("owner", id, "finished");
    expect(single.status).toBe(404);
    expect(job.failures.items).toEqual([
      { id: medium, code: single.code, message: single.error, step: "media.update", retryable: false },
    ]);
  });

  it.each([
    [
      "was renamed before the move was repeated",
      { moment: "before", body: {}, change: { filename: "two.pdf" }, left: { filename: "two.pdf", folder: "" } },
    ],
    [
      "was moved on before the move was repeated",
      { moment: "after", body: {}, change: { folder: "archive" }, left: { filename: "one.pdf", folder: "archive" } },
    ],
    [
      "got another text before a move with a text was repeated",
      {
        moment: "after",
        body: { alt: "A brochure" },
        change: { alt: "The brochure of the year" },
        left: { alt: { en: "The brochure of the year" }, folder: "brochures" },
      },
    ],
  ] as const)(
    "refuses a medium that %s, and leaves the change of the other person",
    async (_what, { moment, body, change, left }) => {
      const site = await bootSite();
      const medium = await site.addMedia("one.pdf");
      let calls = 0;
      site.hooks[moment] = async () => {
        calls += 1;
        if (calls > 1) return undefined;
        await site.answered("updateMedia", "owner", { params: { id: medium }, body: change });
        return failure("TRANSIENT", "the index is busy");
      };
      const { id } = await site.start("startMoveMedias", "owner", await site.listed([medium]), {
        body: { folder: "brochures", ...body },
      });
      const job = await site.until("owner", id, "finished");
      const [stored] = await site.listed([medium]);
      expect(job.failures.items).toEqual([
        expect.objectContaining({
          id: medium,
          code: "CONFLICT",
          details: { reason: "stale", updatedAt: stored?.updatedAt },
          retryable: false,
        }),
      ]);
      expect(await site.kestrel.contracts.get(PERSISTENCE).findOne("media_items", { id: medium })).toMatchObject({
        value: left,
      });
    },
  );

  it("compares the version of a medium that lies in the target folder already when it is moved for the first time", async () => {
    const site = await bootSite();
    const medium = await site.addMedia("one.pdf");
    const selected = await site.listed([medium]);
    await site.answered("updateMedia", "owner", { params: { id: medium }, body: { filename: "two.pdf" } });
    const { id } = await site.start("startMoveMedias", "owner", selected, { body: { folder: "" } });
    const job = await site.until("owner", id, "finished");
    expect(job.failures.items).toMatchObject([
      { id: medium, code: "CONFLICT", details: { reason: "stale" }, retryable: false },
    ]);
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
    expect(job.failures.items).toEqual([
      {
        id: medium,
        code: "TRANSIENT",
        message: "the relay is busy",
        step: "test.hook:end",
        fix: expect.stringContaining("the change is stored") as unknown,
        retryable: false,
        written: true,
        runId: expect.any(String) as unknown,
      },
    ]);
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
    expect(await copy.advance()).toMatchObject({
      status: 503,
      code: "TRANSIENT",
      retryable: false,
      details: { reason: "local-start" },
    });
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
    expect(await site.until("owner", id, "stopped")).toMatchObject({
      open: 1,
      stop: {
        code: "action-gone",
        message: expect.stringContaining("bulkPublishPage") as unknown,
        fix: expect.any(String) as unknown,
      },
      left: { items: [pages[0]?.id] },
    });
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
    expect(await site.run("removeBulkJob", "owner", { params: { id } })).toMatchObject({
      status: 409,
      details: { reason: "under-way", state: "running" },
    });
    expect(await site.run("retryBulkJob", "owner", { params: { id } })).toMatchObject({
      status: 409,
      details: { reason: "under-way", state: "running" },
    });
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
    for (const title of ["One", "Two"])
      jobs.push((await site.start("startPublishPages", "owner", await site.addPages([title]))).id);
    for (const id of jobs) await site.until("owner", id, "finished");
    await db.updateMany("bulk_jobs", { id: jobs[0] }, { phase: "removing" });
    await db.updateMany("bulk_jobs", { id: jobs[1] }, { phase: "starting", expiresAt: null });
    expect(await site.advance()).toMatchObject({ result: { removed: 1 } });
    await site.age();
    expect(await site.advance()).toMatchObject({ result: { removed: 1 } });
    expect(await site.jobRows()).toEqual([]);
  });
});
