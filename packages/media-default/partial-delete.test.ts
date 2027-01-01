import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { eventEnvelope } from "@michaelthielemann/kestrel-contracts/helpers/events.envelope";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { COLLECTION, createMediaDefault, type Config } from "./impl.ts";
import module from "./module.ts";

const CONFIG: Config = {
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 1000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  uploadStaleAfterMs: 900_000,
  anonymousList: "ids",
};
const DAY_MS = 86_400_000;
const START = Date.parse("2026-12-01T10:00:00.000Z");
const DENIED = storageFailure("could not delete the file", Object.assign(new Error("refused"), { code: "EACCES" }));
const LATER = storageFailure(
  "could not delete the file",
  Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
);

async function world() {
  const store = createFakeBlobstore();
  const stored = createFakePersistence();
  const before: { restore?: () => Promise<void> } = {};
  const contested = new Set<unknown>();
  const db: typeof stored = {
    ...stored,
    async updateMany(collection, filter, patch) {
      const hook = "status" in patch && patch.status === "ready" ? before.restore : undefined;
      if (hook !== undefined) delete before.restore;
      await hook?.();
      if ("status" in patch && patch.status === "removing" && contested.has(filter.id)) return ok(0);
      return stored.updateMany(collection, filter, patch);
    },
  };
  const refused = new Map<string, KestrelError<"TRANSIENT">>();
  const tried: string[] = [];
  const unlistable: { refusal?: KestrelError<"TRANSIENT"> } = {};
  const blobs: Blobstore = {
    ...store,
    list: async (prefix) => (unlistable.refusal === undefined ? store.list(prefix) : err(unlistable.refusal)),
    remove: async (key) => {
      const refusal = [...refused].find(([part]) => key.includes(part))?.[1];
      if (refusal === undefined) return store.remove(key);
      tried.push(key);
      return err(refusal);
    },
  };
  const errors: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const infos: Array<{ message: string; data: Record<string, unknown> | undefined }> = [];
  const logger: Logger = {
    ...silentLogger,
    error: (message, data) => void errors.push({ message, data }),
    info: (message, data) => void infos.push({ message, data }),
  };
  let clock = START;
  const media = await createMediaDefault(CONFIG, blobs, db, logger, () => clock);
  const trashed = async (...names: string[]): Promise<string[]> => {
    const ids: string[] = [];
    for (const [index, name] of names.entries())
      ids.push(
        expectOk(
          await media.upload({ filename: `${name}.png`, contentType: "image/png", data: new Uint8Array([index, 1]) }),
        ).item.id,
      );
    expectOk(await media.trash(ids));
    return ids;
  };
  const statusOf = async (id: string): Promise<unknown> =>
    expectOk(await db.findOne<{ id: string; status?: string }>(COLLECTION, { id }))?.status ?? null;
  const listed = async (): Promise<Array<{ id: string; trashedAt: number; expiresAt: number }>> =>
    expectOk(await media.listTrash()).items.map(({ id, trashedAt, expiresAt }) => ({ id, trashedAt, expiresAt }));
  return {
    media,
    store,
    refused,
    contested,
    unlistable,
    tried,
    errors,
    infos,
    trashed,
    statusOf,
    listed,
    before,
    wait: (ms: number) => (clock += ms),
  };
}

describe("media.purge while the store refuses to delete", () => {
  it("deletes the other items when one is refused for good, and names that one", async () => {
    const w = await world();
    const [first = "", second = "", third = ""] = await w.trashed("a", "b", "c");
    w.refused.set(second, DENIED);
    expect(expectOk(await w.media.purge([first, second, third]))).toEqual({
      ids: [first, third],
      skipped: [],
      failed: [{ id: second, message: DENIED.message, reason: "delete-failed" }],
    });
    expect([await w.statusOf(first), await w.statusOf(third)]).toEqual([null, null]);
    expect(w.errors).toEqual([
      {
        message: `media/default: could not delete ${second}: ${DENIED.message}`,
        data: expect.objectContaining({ id: second, reason: "storage-access-denied" }) as unknown,
      },
    ]);

    w.refused.clear();
    expect(expectOk(await w.media.purge([second]))).toEqual({ ids: [second], skipped: [] });
  });

  it("names an item another call is deleting with a reason of its own, and logs no error for it", async () => {
    const w = await world();
    const [first = "", second = ""] = await w.trashed("a", "b");
    const remove = w.store.remove.bind(w.store);
    let during: Awaited<ReturnType<typeof w.media.purge>> | undefined;
    w.store.remove = async (key) => {
      w.store.remove = remove;
      during = await w.media.purge([first, second]);
      return remove(key);
    };
    expect(expectOk(await w.media.purge([first, second]))).toEqual({
      ids: [first],
      skipped: [{ id: second, reason: "not_found" }],
    });
    expect(during).toMatchObject({
      ok: true,
      value: { ids: [second], failed: [{ id: first, reason: "delete-in-progress" }] },
    });
    expect(w.errors).toEqual([]);
    expect(w.infos.filter(({ data }) => data?.reason === "delete-in-progress")).toEqual([
      {
        message: `media/default: this call did not delete ${first}, because another call is deleting it`,
        data: expect.objectContaining({
          id: first,
          hint: expect.stringContaining("delete it again") as unknown,
        }) as unknown,
      },
    ]);
  });

  it("deletes the other items when other calls keep changing one", async () => {
    const w = await world();
    const [first = "", second = "", third = ""] = await w.trashed("a", "b", "c");
    w.contested.add(first);
    expect(expectOk(await w.media.purge([first, second, third]))).toMatchObject({
      ids: [second, third],
      failed: [{ id: first, reason: "delete-failed" }],
    });
    expect(w.errors).toMatchObject([{ data: { id: first, reason: "stale" } }]);
  });

  it.each([
    { when: "at the second item when the store refuses all of them for good", refusal: DENIED, tried: 2 },
    { when: "at the first item when the store can answer later", refusal: LATER, tried: 1 },
  ])("stops $when, answers its failure and leaves the rest in the trash", async ({ refusal, tried }) => {
    const w = await world();
    const ids = await w.trashed("a", "b", "c", "d");
    w.refused.set("", refusal);
    const unfinished = ids.map((id, index) =>
      index < tried
        ? { id, message: refusal.message, reason: "delete-failed" }
        : { id, message: `not tried, because the store refused another item: ${refusal.message}`, reason: "not-tried" },
    );
    expect(expectErr(await w.media.purge(ids), "TRANSIENT")).toEqual({
      ...refusal,
      details: { ...refusal.details, failed: unfinished, skipped: [] },
    });
    expect(w.tried).toHaveLength(tried);
    expect(await Promise.all(ids.slice(tried).map(w.statusOf))).toEqual(ids.slice(tried).map(() => "trashed"));
  });

  it("answers what it deleted before the store stopped, and names every other id once", async () => {
    const w = await world();
    const [first = "", second = "", third = ""] = await w.trashed("a", "b", "c");
    w.refused.set(second, LATER);
    expect(expectOk(await w.media.purge([first, second, third, "no-such-id"]))).toEqual({
      ids: [first],
      skipped: [],
      failed: [
        { id: second, message: LATER.message, reason: "delete-failed" },
        {
          id: third,
          message: `not tried, because the store refused another item: ${LATER.message}`,
          reason: "not-tried",
        },
        {
          id: "no-such-id",
          message: `not tried, because the store refused another item: ${LATER.message}`,
          reason: "not-tried",
        },
      ],
    });
    expect(await w.statusOf(third)).toBe("trashed");
    expect(w.errors.map((line) => line.data?.id)).toEqual([second]);
  });

  it("hands the later steps of the pipeline only the ids it deleted", async () => {
    const w = await world();
    const [first = "", second = "", third = ""] = await w.trashed("a", "b", "c");
    w.refused.set(second, DENIED);
    const handed: unknown[] = [];
    const later = {
      "test.later": async (ctx: Context) => (handed.push(eventEnvelope("media.deleted", ctx).envelope.ids), ok(ctx)),
    };
    const purged = await runPipeline(
      definePipeline({ name: "test", steps: ["media.selectTrash", "media.purge", "test.later"] }),
      { body: { ids: [first, second, third, "no-such-id"] } },
      { modules: [{ module, instance: w.media }], steps: later },
    );
    expect(purged).toMatchObject({
      status: 200,
      result: {
        ids: [first, third],
        skipped: [{ id: "no-such-id", reason: "not_found" }],
        failed: [{ id: second, message: DENIED.message, reason: "delete-failed" }],
      },
    });
    expect(handed).toEqual([[first, third]]);
  });

  it("names the skipped and the failed ids in the error when it deleted nothing", async () => {
    const w = await world();
    const [first = "", second = ""] = await w.trashed("a", "b");
    w.refused.set(second, DENIED);
    const select = {
      "test.select": async (ctx: Context) =>
        ok({ ...ctx, result: { ids: [second], skipped: [{ id: first, reason: "referenced" }] } }),
    };
    const purged = await runPipeline(
      definePipeline({ name: "test", steps: ["test.select", "media.purge"] }),
      {},
      { modules: [{ module, instance: w.media }], steps: select },
    );
    expect(purged).toMatchObject({
      status: 503,
      code: "TRANSIENT",
      details: {
        reason: "storage-access-denied",
        skipped: [{ id: first, reason: "referenced" }],
        failed: [{ id: second, message: DENIED.message, reason: "delete-failed" }],
      },
    });
  });
});

describe("a delete whose row is gone while the store refuses to list what is left", () => {
  const logged = (id: string): unknown => ({
    message: `media/default: ${id} is deleted, but files left under its id could not be removed: ${DENIED.message}`,
    data: expect.objectContaining({
      id,
      reason: "storage-access-denied",
      hint: expect.stringContaining(", then run media.reconcileDelete and media.syncPublic") as unknown,
    }) as unknown,
  });

  it("counts every item as deleted, hands it to the later steps and logs what stayed", async () => {
    const w = await world();
    const [first = "", second = ""] = await w.trashed("a", "b");
    w.unlistable.refusal = DENIED;
    const handed: unknown[] = [];
    const later = {
      "test.later": async (ctx: Context) => (handed.push(eventEnvelope("media.deleted", ctx).envelope.ids), ok(ctx)),
    };
    const purged = await runPipeline(
      definePipeline({ name: "test", steps: ["media.selectTrash", "media.purge", "test.later"] }),
      { body: { ids: [first, second] } },
      { modules: [{ module, instance: w.media }], steps: later },
    );
    expect(purged.status).toBe(200);
    expect(purged.result).toEqual({ ids: [first, second], skipped: [] });
    expect(handed).toEqual([[first, second]]);
    expect([await w.statusOf(first), await w.statusOf(second)]).toEqual([null, null]);
    expect(w.errors).toEqual([logged(first), logged(second)]);
  });

  it("answers media.remove with success", async () => {
    const w = await world();
    const [id = ""] = await w.trashed("a");
    w.unlistable.refusal = DENIED;
    expectOk(await w.media.remove(id));
    expect(await w.statusOf(id)).toBeNull();
    expect(w.errors).toEqual([logged(id)]);
  });
});

describe("an item whose delete the store refused", () => {
  it.each([
    { selection: "media.selectAllTrash", waited: 0 },
    { selection: "media.selectExpiredTrash", waited: 0 },
    { selection: "media.selectExpiredTrash", waited: 31 * DAY_MS },
  ])(
    "is purged by the next $selection after $waited ms, which hands it to media.deleted",
    async ({ selection, waited }) => {
      const w = await world();
      const [id = ""] = await w.trashed("a");
      w.refused.set(id, DENIED);
      expectErr(await w.media.purge([id]), "TRANSIENT");
      expect(await w.statusOf(id)).toBe("removing");
      w.wait(waited);
      w.refused.clear();
      const handed: unknown[] = [];
      const later = {
        "test.later": async (ctx: Context) => (handed.push(eventEnvelope("media.deleted", ctx).envelope.ids), ok(ctx)),
      };
      const purged = await runPipeline(
        definePipeline({ name: "test", steps: [selection, "media.purge", "test.later"] }),
        {},
        { modules: [{ module, instance: w.media }], steps: later },
      );
      expect(purged).toMatchObject({ status: 200, result: { ids: [id], skipped: [] } });
      expect(handed).toEqual([[id]]);
      expect(await w.statusOf(id)).toBeNull();
    },
  );

  it("stays in the listing of the trash with its times, beside the trashed ones", async () => {
    const w = await world();
    const [first = "", second = ""] = await w.trashed("a", "b");
    const before = await w.listed();
    w.refused.set(first, DENIED);
    w.wait(1000);
    expectErr(await w.media.purge([first]), "TRANSIENT");
    expect(await w.listed()).toEqual(before);
    expect(before.map((item) => item.id).sort()).toEqual([first, second].sort());
    expect(expectOk(await w.media.listTrash({ q: "a.png" })).items.map((item) => item.id)).toEqual([first]);
  });

  it("is marked in the listing that media.listTrash answers, and a trashed one is not", async () => {
    const w = await world();
    const [first = "", second = ""] = await w.trashed("a", "b");
    w.refused.set(first, DENIED);
    expectErr(await w.media.purge([first]), "TRANSIENT");
    const listing = async (q: string): Promise<unknown> =>
      (
        await runPipeline(
          definePipeline({ name: "test", steps: ["media.listTrash"] }),
          { query: { q } },
          { modules: [{ module, instance: w.media }] },
        )
      ).result;
    expect(await listing("a.png")).toMatchObject({ total: 1, items: [{ id: first, path: null, deleteStarted: true }] });
    expect(await listing("b.png")).toMatchObject({ total: 1, items: [{ id: second }] });
    expect(await listing("b.png")).not.toHaveProperty("items.0.deleteStarted");
  });

  it("is listed as well when it was deleted without the trash", async () => {
    const w = await world();
    const { id } = expectOk(
      await w.media.upload({ filename: "a.png", contentType: "image/png", data: new Uint8Array([1]) }),
    ).item;
    w.refused.set(id, DENIED);
    expectErr(await w.media.remove(id), "TRANSIENT");
    expect((await w.listed()).map((item) => item.id)).toEqual([id]);
    expect(expectOk(await w.media.trashIds())).toEqual([id]);
  });

  it("is not restored, and the answer says that its delete has begun", async () => {
    const w = await world();
    const [id = ""] = await w.trashed("a");
    w.refused.set(id, DENIED);
    expectErr(await w.media.purge([id]), "TRANSIENT");
    expect(expectOk(await w.media.restore([id, "no-such-id"]))).toMatchObject({
      ids: [],
      skipped: [
        { id, reason: "delete_started" },
        { id: "no-such-id", reason: "not_found" },
      ],
    });
    expect(await w.statusOf(id)).toBe("removing");
  });

  it("is not restored either when the purge begins during the restore", async () => {
    const w = await world();
    const [id = ""] = await w.trashed("a");
    w.refused.set(id, DENIED);
    w.before.restore = async () => void expectErr(await w.media.purge([id]), "TRANSIENT");
    expect(expectOk(await w.media.restore([id]))).toMatchObject({
      ids: [],
      skipped: [{ id, reason: "delete_started" }],
    });
  });
});

describe("media.reconcile with delete while the store refuses to delete", () => {
  const strays = (...names: string[]): string[] => names.map((name) => `media/stray-${name}/x.png`);

  it("deletes the other files, then fails and names every file it could not delete", async () => {
    const w = await world();
    const keys = strays("a", "b", "c", "d", "e");
    for (const key of keys) expectOk(await w.store.put(key, new Uint8Array([1])));
    w.refused.set("stray-b", DENIED).set("stray-d", DENIED);
    const failed = expectErr(await w.media.reconcile({ delete: true }), "TRANSIENT");
    expect(failed).toMatchObject({
      message: `media/default: 2 of 5 files without a media item could not be deleted: ${DENIED.message}`,
      retryable: false,
      details: { reason: "storage-access-denied", keys: strays("b", "d"), untried: 0 },
    });
    expect(
      expectOk(await w.store.list("media/"))
        .map((info) => info.key)
        .sort(),
    ).toEqual(strays("b", "d"));
    expect(w.errors.map((line) => line.data)).toEqual(
      strays("b", "d").map((key) => expect.objectContaining({ key, reason: "storage-access-denied" }) as unknown),
    );
    expect(w.infos).toEqual([
      {
        message: "media/default: blobstore and media_items disagree",
        data: { blobsWithoutRow: 5, rowsWithoutBlob: 0, deleted: 3 },
      },
    ]);
  });

  it.each([
    {
      when: "at the second file when the store refuses all of them for good",
      refusal: DENIED,
      tried: ["a", "b"],
      rest: 2,
    },
    { when: "at the first file when the store can answer later", refusal: LATER, tried: ["a"], rest: 3 },
  ])("stops $when, and says how many it did not try", async ({ refusal, tried, rest }) => {
    const w = await world();
    for (const key of strays("a", "b", "c", "d")) expectOk(await w.store.put(key, new Uint8Array([1])));
    w.refused.set("stray", refusal);
    const failed = expectErr(await w.media.reconcile({ delete: true }), "TRANSIENT");
    expect(failed).toMatchObject({
      message: `media/default: ${tried.length} of 4 files without a media item could not be deleted, and ${rest} were not tried: ${refusal.message}`,
      retryable: refusal.retryable,
      details: { keys: strays(...tried), untried: rest },
    });
    w.refused.clear();
    expect(expectOk(await w.media.reconcile({ delete: true })).blobsWithoutRow).toEqual(strays("a", "b", "c", "d"));
  });
});
