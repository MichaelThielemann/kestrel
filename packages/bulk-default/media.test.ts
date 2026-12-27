import { afterEach, describe, expect, it } from "vitest";
import type { PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err } from "@michaelthielemann/kestrel/result";
import { unmergedCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { bootSite, endsAt, server, stopSites, type Site } from "./__fixtures__/site.ts";

afterEach(stopSites);

async function trashed(site: Site, ...names: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const name of names) ids.push(await site.addMedia(name));
  await site.answered("trashMedia", "owner", { body: { ids } });
  return ids;
}

const entries = (ids: readonly string[]) => ids.map((id) => ({ id }));

describe.each(["direct", "queue"] as const)(
  "a bulk job that deletes media from the trash for good with events-%s",
  (delivery) => {
    it("deletes each once, and after the end of the process tells whether its event is certain", async () => {
      for (const moment of ["after", "end"] as const) {
        const boot = server({ delivery });
        const first = await boot();
        const media = await trashed(first, "one.pdf", "two.pdf");
        const { id } = await first.start("startDeleteTrashedMedias", "owner", entries(media));
        const second = await endsAt(first, moment, media[0], boot);
        const job = await second.until("owner", id, "finished");
        expect(job.failures.items).toEqual(
          moment === "end"
            ? []
            : [
                expect.objectContaining({
                  id: media[0],
                  details: { reason: "written-before-lost-outcome", steps: ["events.emit:media.deleted"] },
                  retryable: false,
                  written: true,
                }),
              ],
        );
        expect(await Promise.all(media.map((medium) => second.folder(medium)))).toEqual([null, null]);
        await expect
          .poll(async () => (await second.audited()).sort())
          .toEqual((moment === "end" ? media : [media[1]]).map((medium) => `media.deleted ${medium ?? ""}`).sort());
        await second.stop();
      }
    });

    it("leaves no part of a medium whose file was gone when the process ended, and says that its event was not raised", async () => {
      const blobs = createFakeBlobstore();
      const boot = server({ delivery, blobs });
      const first = await boot();
      const [medium = ""] = await trashed(first, "one.pdf");
      const remove = blobs.remove.bind(blobs);
      const ended = new Promise<void>((resolve) => {
        blobs.remove = async (key) => {
          blobs.remove = remove;
          const removed = await remove(key);
          first.kill();
          resolve();
          return removed;
        };
      });
      const { id } = await first.start("startDeleteTrashedMedias", "owner", entries([medium]));
      await ended;
      await first.stop();
      const second = await boot();
      await second.age();
      const job = await second.until("owner", id, "finished");
      expect(job.failures.items).toMatchObject([
        {
          id: medium,
          details: { reason: "written-before-lost-outcome", steps: ["events.emit:media.deleted"] },
          retryable: false,
          written: true,
        },
      ]);
      expect(await second.folder(medium)).toBeNull();
      expect(expectOk(await blobs.list("media/"))).toEqual([]);
      expect(await second.audited()).toEqual([]);
    });
  },
);

describe("a bulk job on media whose entries are refused", () => {
  it("leaves a medium alone that was restored meanwhile, says so as the single action does and deletes the rest", async () => {
    const site = await bootSite();
    const media = await trashed(site, "one.pdf", "two.pdf", "three.pdf");
    const [, restored = ""] = media;
    await site.answered("restoreMedia", "owner", { body: { ids: [restored] } });
    const single = await site.run("deleteTrashedMedia", "owner", { params: { id: restored } });
    const { id } = await site.start("startDeleteTrashedMedias", "owner", entries(media));
    const job = await site.until("owner", id, "finished");
    expect(single).toMatchObject({ status: 409, details: { reason: "not-trashed" } });
    expect(job.failures.items).toEqual([
      {
        id: restored,
        code: single.code,
        message: single.error,
        step: single.step,
        details: single.details,
        retryable: false,
      },
    ]);
    expect(job).toMatchObject({ done: 2, failed: 1 });
    expect(await site.folder(restored)).toBe("");
  });

  it("names the taken name for a medium whose name the target folder holds, and moves the rest", async () => {
    const site = await bootSite();
    const holder = await site.addMedia("one.pdf");
    await site.answered("updateMedia", "owner", { params: { id: holder }, body: { folder: "brochures" } });
    const media = [await site.addMedia("one.pdf"), await site.addMedia("two.pdf")];
    const { id } = await site.start("startMoveMedias", "owner", await site.listed(media), {
      body: { folder: "brochures" },
    });
    const job = await site.until("owner", id, "finished");
    expect(job.failures.items).toMatchObject([
      { id: media[0], code: "CONFLICT", step: "media.update", details: { reason: "name-taken" }, retryable: false },
    ]);
    expect(await Promise.all(media.map((medium) => site.folder(medium)))).toEqual(["", "brochures"]);
  });
});

describe("a bulk move to a folder whose name is too long", () => {
  it("is refused at the start with the reason and the limit of the single move, and stores no job", async () => {
    const site = await bootSite();
    const medium = await site.addMedia("one.pdf");
    const folder = "f".repeat(1025);
    const single = await site.run("updateMedia", "owner", { params: { id: medium }, body: { folder } });
    expect(single).toMatchObject({ status: 400, details: { reason: "too-long", field: "folder", limit: 1024 } });
    const selection = { kind: "entries", entries: await site.listed([medium]) };
    const started = await site.run("startMoveMedias", "owner", {
      body: { requestKey: "key", selection, body: { folder } },
    });
    expect(started).toMatchObject({
      status: 400,
      error: "bulk/default: folder has 1025 characters, more than the 1024 allowed",
      details: { reason: "too-long", field: "folder", limit: 1024 },
    });
    expect((await site.answered("bulkJobs", "owner")).total).toBe(0);
    const longest = await site.start("startMoveMedias", "owner", await site.listed([medium]), {
      requestKey: "key",
      body: { folder: `/${"f".repeat(1024)}/ ` },
    });
    await site.until("owner", longest.id, "finished");
    expect(await site.folder(medium)).toBe("f".repeat(1024));
  });
});

describe("a bulk move to a folder whose name is stored in another form than it was sent", () => {
  const corrected = (written: string, ...changes: string[]) => ({
    corrections: [{ path: "/body/folder", written, changes }],
    total: 1,
  });

  it.each([
    [" brochures ", "brochures", ["edge-white-space"]],
    ["/brochures//2026/", "brochures/2026", ["address-form"]],
    [" ", "", ["edge-white-space"]],
  ])("moves every medium from %j on to %j, and the start says so once", async (sent, stored, changes) => {
    const site = await bootSite();
    const media = [await site.addMedia("one.pdf"), await site.addMedia("two.pdf")];
    for (const id of media)
      await site.answered("updateMedia", "owner", { params: { id }, body: { folder: "archive" } });
    const started = await site.start("startMoveMedias", "owner", await site.listed(media), { body: { folder: sent } });
    expect(started).toMatchObject({ body: { folder: stored }, _corrected: corrected(stored, ...changes) });
    const job = await site.until("owner", started.id, "finished");
    expect(job).toMatchObject({ done: 2, failed: 0, body: { folder: stored } });
    expect(job).not.toHaveProperty("_corrected");
    expect(await Promise.all(media.map((medium) => site.folder(medium)))).toEqual([stored, stored]);
  });

  it("answers the job of the same key again, whichever way the folder is written, and says only what this request had corrected", async () => {
    const site = await bootSite();
    const media = await site.listed([await site.addMedia("one.pdf")]);
    const first = await site.start("startMoveMedias", "owner", media, {
      requestKey: "key",
      body: { folder: "brochures " },
    });
    expect(
      await site.start("startMoveMedias", "owner", media, { requestKey: "key", body: { folder: "brochures " } }),
    ).toMatchObject({ id: first.id, _corrected: corrected("brochures", "edge-white-space") });
    const plain = await site.start("startMoveMedias", "owner", media, {
      requestKey: "key",
      body: { folder: "brochures" },
    });
    expect(plain.id).toBe(first.id);
    expect(plain).not.toHaveProperty("_corrected");
  });

  it("compares the folder an action sets with the corrected one of the request", async () => {
    const site = await bootSite({ starts: { startArchive: "bulkMoveMedia?action=archive&set.folder=archive" } });
    const media = await site.listed([await site.addMedia("one.pdf")]);
    expect(await site.start("startArchive", "owner", media, { body: { folder: " archive" } })).toMatchObject({
      body: { folder: "archive" },
      _corrected: corrected("archive", "edge-white-space"),
    });
  });

  it("corrects the texts of the change once as well, before the entries", async () => {
    const site = await bootSite();
    const media = [await site.addMedia("one.pdf"), await site.addMedia("two.pdf")];
    const started = await site.start("startMoveMedias", "owner", await site.listed(media), {
      body: { folder: "brochures", title: "Spring\u0000\u0007" },
    });
    expect(started).toMatchObject({
      body: { folder: "brochures", title: "Spring\u0007" },
      _corrected: {
        corrections: [
          { path: "/body/title", written: "Spring\u0007", changes: ["control-characters"], removed: ["U+0000"] },
        ],
        total: 1,
      },
    });
    expect(await site.until("owner", started.id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await Promise.all(media.map((medium) => site.folder(medium)))).toEqual(["brochures", "brochures"]);
  });

  it("leaves nothing for the entries to correct, and no pipeline of the site keeps a correction to itself", async () => {
    const site = await bootSite();
    expect(unmergedCorrections(site.kestrel.describe())).toEqual([]);
  });
});

describe("what a failed entry of a bulk job on media says about its change", () => {
  const marks = (item: object | undefined) => ({
    written: item !== undefined && "written" in item ? item.written : undefined,
    writtenUnknown: item !== undefined && "writtenUnknown" in item ? item.writtenUnknown : undefined,
  });
  const refusal = failure("TRANSIENT", "the index is busy");
  const moved = async (site: Site, medium: string) => {
    const { id } = await site.start("startMoveMedias", "owner", await site.listed([medium]), {
      body: { folder: "brochures" },
    });
    return site.until("owner", id, "finished");
  };

  it("carries no mark when a step in front of the change failed or the change itself was refused", async () => {
    const site = await bootSite({ bulk: { maxAttempts: 1 } });
    const medium = await site.addMedia("one.pdf");
    site.hooks.before = () => refusal;
    expect(marks((await moved(site, medium)).failures.items[0])).toEqual({});
    delete site.hooks.before;
    const stale = await site.start("startMoveMedias", "owner", [{ id: medium, updatedAt: 1 }], {
      body: { folder: "brochures" },
    });
    const job = await site.until("owner", stale.id, "finished");
    expect(job.failures.items).toMatchObject([{ details: { reason: "stale" } }]);
    expect(marks(job.failures.items[0])).toEqual({});
  });

  it("says that the change is stored when a step behind it failed, and what to do about it", async () => {
    const site = await bootSite({ bulk: { maxAttempts: 1 } });
    const medium = await site.addMedia("one.pdf");
    site.hooks.after = () => refusal;
    const [passing] = (await moved(site, medium)).failures.items;
    expect(passing).toMatchObject({
      step: "test.hook:after",
      retryable: true,
      written: true,
      fix: expect.stringContaining("try the entry again") as unknown,
    });
    site.hooks.after = () => failure("CONFLICT", "the index refuses the medium");
    const other = await site.addMedia("two.pdf");
    const [final] = (await moved(site, other)).failures.items;
    expect(final).toMatchObject({
      step: "test.hook:after",
      retryable: false,
      written: true,
      fix: expect.stringContaining("the change is stored") as unknown,
    });
    expect(await site.folder(other)).toBe("brochures");
  });

  it("keeps saying that the change is stored when a later attempt fails in front of it", async () => {
    const site = await bootSite({ bulk: { maxAttempts: 2 } });
    const medium = await site.addMedia("one.pdf");
    let runs = 0;
    site.hooks.before = () => ((runs += 1) === 1 ? undefined : refusal);
    site.hooks.after = () => refusal;
    expect(marks((await moved(site, medium)).failures.items[0])).toEqual({ written: true });
  });

  it("still says so when the user tries the entry again and it fails in front of the change", async () => {
    const site = await bootSite({ bulk: { maxAttempts: 1 } });
    const medium = await site.addMedia("one.pdf");
    site.hooks.after = () => refusal;
    const { id } = await moved(site, medium);
    site.hooks.before = () => refusal;
    await site.answered("retryBulkJob", "owner", { params: { id } });
    expect(marks((await site.until("owner", id, "finished")).failures.items[0])).toEqual({ written: true });
  });

  it("says that it is not known when the store failed during the change", async () => {
    const blobs = createFakeBlobstore();
    const site = await bootSite({ blobs, bulk: { maxAttempts: 1 } });
    const [medium = ""] = await trashed(site, "one.pdf");
    const remove = blobs.remove.bind(blobs);
    blobs.remove = async () => err(failure("TRANSIENT", "the store is busy"));
    const { id } = await site.start("startDeleteTrashedMedias", "owner", entries([medium]));
    const job = await site.until("owner", id, "finished");
    blobs.remove = remove;
    expect(job.failures.items).toMatchObject([{ step: "media.removeTrashed", retryable: true }]);
    expect(marks(job.failures.items[0])).toEqual({ writtenUnknown: true });
  });

  it("says that it is not known when a pipeline that changes the medium with a step of its own failed there or behind it", async () => {
    const saved = (pipelines: PipelineDefinition[]): PipelineDefinition[] =>
      pipelines.map((pipeline) =>
        pipeline.name === "updateMedia"
          ? { ...pipeline, steps: pipeline.steps.map((step) => (step === "media.update" ? "test.touch:medium" : step)) }
          : pipeline,
      );
    const site = await bootSite({ saved, bulk: { maxAttempts: 1 } });
    const medium = await site.addMedia("one.pdf");
    site.hooks.after = () => refusal;
    const { id } = await site.start("startMoveMedias", "owner", [{ id: medium }], { body: { folder: "brochures" } });
    expect(marks((await site.until("owner", id, "finished")).failures.items[0])).toEqual({ writtenUnknown: true });
  });

  it("says that it is not known when every run of the entry was lost", async () => {
    const boot = server({ bulk: { maxAttempts: 1 } });
    const first = await boot();
    const medium = await first.addMedia("one.pdf");
    const { id } = await first.start("startDeleteMedias", "owner", entries([medium]));
    const second = await endsAt(first, "before", medium, boot);
    const job = await second.until("owner", id, "finished");
    expect(job.failures.items).toMatchObject([{ details: { reason: "run-lost" }, retryable: true }]);
    expect(marks(job.failures.items[0])).toEqual({ writtenUnknown: true });
  });
});

describe("an entry of a bulk job on media whose last run was lost", () => {
  it("still carries what an earlier run said of the change", async () => {
    const boot = server({ bulk: { maxAttempts: 2 } });
    const first = await boot();
    const medium = await first.addMedia("one.pdf");
    let runs = 0;
    first.hooks.after = () => failure("TRANSIENT", "the index is busy");
    const { id } = await first.start("startMoveMedias", "owner", await first.listed([medium]), {
      body: { folder: "brochures" },
    });
    await expect.poll(async () => (await first.entryRows(id))[0]?.state).toBe("retrying");
    first.hooks.before = () => {
      runs += 1;
      first.kill();
    };
    await first.answered("advanceBulkJobs", "owner").catch(() => undefined);
    await expect.poll(() => runs).toBe(1);
    await first.stop();
    const second = await boot();
    await second.age();
    const [failed] = (await second.until("owner", id, "finished")).failures.items;
    expect(failed).toMatchObject({
      details: { reason: "run-lost" },
      retryable: true,
      written: true,
      message: expect.stringContaining("the change is stored") as unknown,
    });
    expect(failed).not.toHaveProperty("writtenUnknown");
  });
});

describe("a failed entry of a bulk job on documents", () => {
  it("never says that its change is not known, since the write and its record are one transaction", async () => {
    const boot = server({ bulk: { maxAttempts: 1 } });
    const first = await boot();
    const pages = await first.addPages(["One"]);
    const { id } = await first.start("startPublishPages", "owner", pages);
    const second = await endsAt(first, "before", pages[0]?.id, boot);
    const [failed] = (await second.until("owner", id, "finished")).failures.items;
    expect(failed).toMatchObject({ details: { reason: "run-lost" } });
    expect(failed).not.toHaveProperty("writtenUnknown");
  });
});
