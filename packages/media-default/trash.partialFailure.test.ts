import { describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { type Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { FOLDERS, type Media } from "./impl.ts";
import module, { configSchema } from "./module.ts";

interface Flaky extends Blobstore {
  blobs: Map<string, Uint8Array>;
  failRemove: (key: string) => boolean;
  failPut: (key: string) => boolean;
}

function flakyBlobs(): Flaky {
  const blobs = new Map<string, Uint8Array>();
  const self: Flaky = {
    blobs,
    failRemove: () => false,
    failPut: () => false,
    async put(key, data) {
      if (self.failPut(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
      blobs.set(key, data);
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      if (self.failRemove(key)) return err(failure("TRANSIENT", `cannot remove ${key}`));
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", from));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.byteLength })));
    },
  };
  return self;
}

async function setup() {
  const blobs = flakyBlobs();
  const base = createFakePersistence();
  const broken = new Set<string>();
  const db: Persistence = {
    ...base,
    async updateMany(collection, filter, patch) {
      const id = (filter as { id?: unknown }).id;
      if (typeof id === "string" && broken.has(id)) return err(failure("TRANSIENT", `cannot update ${id}`));
      return base.updateMany(collection, filter, patch);
    },
  };
  const providers = new Map<string, unknown>([
    [BLOBSTORE.name, blobs],
    [PERSISTENCE.name, db],
  ]);
  const media = boundaryCast<Media>(
    await module.setup(configSchema.parse({ allowedTypes: ["image/*"], publicCopy: { prefix: "site/" } }), {
      get: <T>(contract: { name: string }): T => boundaryCast<T>(providers.get(contract.name), "host"),
      find: () => undefined,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    }),
    "host",
  );
  return { media, blobs, broken, store: base };
}

async function put(media: Media, filename: string, folder = ""): Promise<{ id: string; filename: string }> {
  const { item } = expectOk(
    await media.upload({ filename, contentType: "image/png", data: new Uint8Array([filename.length, 1]) }, folder),
  );
  return { id: item.id, filename: item.filename };
}

const copyKeyOf = (item: { id: string; filename: string }): string => `site/media/${item.id}/${item.filename}`;

function run(
  media: Media,
  steps: string[],
  input: Parameters<typeof runPipeline>[1],
  seen: { ids: unknown } = { ids: null },
) {
  const capture = async (ctx: Context) => {
    seen.ids = boundaryCast<{ ids?: unknown }>(ctx.result, "host").ids;
    return ok(ctx);
  };
  return runPipeline(definePipeline({ name: "test", steps }), input, {
    modules: [{ module, instance: media }],
    steps: { "test.capture": capture },
  });
}

describe("media.trash when storage fails in the middle of a block", () => {
  it("keeps the ids it moved, names the id whose public copy stayed, and hands every moved id to the next step", async () => {
    const { media, blobs } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    const c = await put(media, "c.png");
    blobs.failRemove = (key) => key === copyKeyOf(b);
    const seen: { ids: unknown } = { ids: null };

    const res = await run(media, ["media.trash", "test.capture"], { body: { ids: [a.id, b.id, c.id] } }, seen);

    expect(res.status).toBe(200);
    expect(res.result).toEqual({
      ids: [a.id, b.id, c.id],
      unchanged: [],
      skipped: [],
      trashVersions: { [a.id]: 1, [b.id]: 1, [c.id]: 1 },
      copyFailed: [{ id: b.id, message: expect.stringContaining("cannot remove") as unknown }],
    });
    expect(seen.ids).toEqual([a.id, b.id, c.id]);
    expect(expectOk(await media.get(b.id))).toBeNull();
    expect(blobs.blobs.has(copyKeyOf(b))).toBe(true);
    expect(blobs.blobs.has(copyKeyOf(a))).toBe(false);
    expect(blobs.blobs.has(copyKeyOf(c))).toBe(false);
  });

  it("cleans the public copy up when the same ids are trashed again", async () => {
    const { media, blobs } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    blobs.failRemove = (key) => key === copyKeyOf(b);
    expectOk(await media.trash([a.id, b.id]));
    blobs.failRemove = () => false;

    const again = expectOk(await media.trash([a.id, b.id]));

    expect(again).toEqual({
      ids: [a.id, b.id],
      unchanged: [a.id, b.id],
      skipped: [],
      trashVersions: { [a.id]: 1, [b.id]: 1 },
    });
    expect(blobs.blobs.has(copyKeyOf(b))).toBe(false);
  });

  it("leaves an id whose status could not be changed in its state and names it in failed", async () => {
    const { media, blobs, broken } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    const c = await put(media, "c.png");
    broken.add(b.id);
    const seen: { ids: unknown } = { ids: null };

    const res = await run(media, ["media.trash", "test.capture"], { body: { ids: [a.id, b.id, c.id] } }, seen);

    expect(res.status).toBe(200);
    expect(res.result).toEqual({
      ids: [a.id, c.id],
      unchanged: [],
      skipped: [],
      trashVersions: { [a.id]: 1, [c.id]: 1 },
      failed: [{ id: b.id, message: expect.stringContaining("cannot update") as unknown }],
    });
    expect(seen.ids).toEqual([a.id, c.id]);
    expect(expectOk(await media.get(b.id))?.id).toBe(b.id);
    expect(blobs.blobs.has(copyKeyOf(b))).toBe(true);
  });

  it("names both kinds of failure in one answer", async () => {
    const { media, blobs, broken } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    broken.add(a.id);
    blobs.failRemove = (key) => key === copyKeyOf(b);
    const outcome = expectOk(await media.trash([a.id, b.id]));
    expect(outcome.ids).toEqual([b.id]);
    expect(outcome.failed?.map((f) => f.id)).toEqual([a.id]);
    expect(outcome.copyFailed?.map((f) => f.id)).toEqual([b.id]);
  });

  it("answers with the error when no id reached the trash and one failed", async () => {
    const { media, broken } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    broken.add(a.id);
    broken.add(b.id);
    expect(expectErr(await media.trash([a.id, b.id]), "TRANSIENT").message).toContain("cannot update");
    const res = await run(media, ["media.trash"], { body: { ids: [a.id] } });
    expect(res.status).toBe(503);
  });

  it("answers ok when nothing failed and nothing was found", async () => {
    const { media } = await setup();
    expect(expectOk(await media.trash(["unknown"]))).toEqual({
      ids: [],
      unchanged: [],
      skipped: [{ id: "unknown", reason: "not_found" }],
      trashVersions: {},
    });
  });

  it("trashes the rest of a folder and keeps the folder while an item stayed", async () => {
    const { media, broken, store } = await setup();
    const a = await put(media, "a.png", "docs");
    const b = await put(media, "b.png", "docs");
    broken.add(b.id);

    const outcome = expectOk(await media.trashFolder("docs"));

    expect(outcome?.ids).toEqual([a.id]);
    expect(outcome?.failed?.map((f) => f.id)).toEqual([b.id]);
    expect(expectOk(await media.folders())).toEqual([{ folder: "docs", count: 1 }]);
    expect(expectOk(await store.findMany(FOLDERS, { path: "docs" })).items).toHaveLength(1);
  });
});

describe("media.restore when storage fails in the middle of a block", () => {
  it("keeps the ids it brought back and names the id whose public copy was not written", async () => {
    const { media, blobs } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    const c = await put(media, "c.png");
    expectOk(await media.trash([a.id, b.id, c.id]));
    blobs.failPut = (key) => key === copyKeyOf(b);
    const seen: { ids: unknown } = { ids: null };

    const res = await run(media, ["media.restore", "test.capture"], { body: { ids: [a.id, b.id, c.id] } }, seen);

    expect(res.status).toBe(200);
    expect(res.result).toEqual({
      ids: [a.id, b.id, c.id],
      unchanged: [],
      skipped: [],
      renamed: [],
      trashVersions: { [a.id]: 2, [b.id]: 2, [c.id]: 2 },
      copyFailed: [{ id: b.id, message: expect.stringContaining("cannot write") as unknown }],
    });
    expect(seen.ids).toEqual([a.id, b.id, c.id]);
    expect(expectOk(await media.get(b.id))?.id).toBe(b.id);
    expect(blobs.blobs.has(copyKeyOf(b))).toBe(false);
    expect(blobs.blobs.has(copyKeyOf(c))).toBe(true);
  });

  it("writes the public copy when the same ids are restored again", async () => {
    const { media, blobs } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    expectOk(await media.trash([a.id, b.id]));
    blobs.failPut = (key) => key === copyKeyOf(b);
    expectOk(await media.restore([a.id, b.id]));
    blobs.failPut = () => false;

    const again = expectOk(await media.restore([a.id, b.id]));

    expect(again).toEqual({
      ids: [a.id, b.id],
      unchanged: [a.id, b.id],
      skipped: [],
      renamed: [],
      trashVersions: { [a.id]: 2, [b.id]: 2 },
    });
    expect(blobs.blobs.has(copyKeyOf(b))).toBe(true);
  });

  it("leaves an id whose status could not be changed in the trash and names it in failed", async () => {
    const { media, broken } = await setup();
    const a = await put(media, "a.png");
    const b = await put(media, "b.png");
    expectOk(await media.trash([a.id, b.id]));
    broken.add(a.id);

    const outcome = expectOk(await media.restore([a.id, b.id]));

    expect(outcome.ids).toEqual([b.id]);
    expect(outcome.failed).toEqual([{ id: a.id, message: expect.stringContaining("cannot update") as unknown }]);
    expect(expectOk(await media.get(a.id))).toBeNull();
    expect(expectOk(await media.get(b.id))?.id).toBe(b.id);
  });

  it("answers with the error when no id came back and one failed", async () => {
    const { media, broken } = await setup();
    const a = await put(media, "a.png");
    expectOk(await media.trash([a.id]));
    broken.add(a.id);
    expectErr(await media.restore([a.id]), "TRANSIENT");
  });
});

describe("the trash and restore step descriptions", () => {
  it("say how to read a purge reason that a client does not know", () => {
    const described = module.describe!(
      boundaryCast<Media>({ listLimits: () => ({ max: 200, fallback: 200 }), publicCopyEnabled: () => true }, "host"),
    );
    expect(JSON.stringify(described.purge?.output)).toContain("a client treats one it does not know as delete-failed");
  });

  it("list copyFailed and failed as optional fields of the answer", () => {
    const described = module.describe!(
      boundaryCast<Media>({ listLimits: () => ({ max: 200, fallback: 200 }), publicCopyEnabled: () => true }, "host"),
    );
    for (const name of ["trash", "restore"] as const) {
      const output = boundaryCast<{ properties: Record<string, unknown>; required: string[] }>(
        described[name]?.output,
        "host",
      );
      expect(Object.keys(output.properties)).toEqual(expect.arrayContaining(["copyFailed", "failed"]));
      expect(output.required).not.toContain("copyFailed");
      expect(output.required).not.toContain("failed");
    }
  });
});
