import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import module, { configSchema } from "./module.ts";
import { COLLECTION, createMediaDefault, type Config } from "./impl.ts";

type MemoryBlobstore = Blobstore & { blobs: Map<string, Uint8Array> };

function memoryBlobstore(): MemoryBlobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, data) {
      blobs.set(key, data);
      return ok();
    },
    async get(key) {
      return ok(blobs.get(key) ?? null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.byteLength })));
    },
  };
}

function chunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.byteLength);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(width: number, height: number): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 1;
  const rows = Buffer.alloc(height * (1 + Math.ceil(width / 8)));
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(rows)),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

const avif = (): Uint8Array =>
  new Uint8Array([0, 0, 0, 0x18, ...Buffer.from("ftypavif"), 0, 0, 0, 0, ...Buffer.from("avifmif1")]);

const noLogger: Logger = { step() {}, info() {}, error() {} };
const baseConfig: Config = {
  allowedTypes: ["image/*"],
  deniedTypes: [],
  maxBytes: 1024 * 1024,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
};

async function setup(
  overrides: Partial<Config> = {},
  db: FakePersistence = createFakePersistence(),
  blobs: MemoryBlobstore = memoryBlobstore(),
) {
  const media = await createMediaDefault({ ...baseConfig, ...overrides }, blobs, db, noLogger);
  const rows = async (): Promise<number> => expectOk(await db.count(COLLECTION, {}));
  return { media, db, blobs, rows };
}

const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";

describe("media/default: maxPixels", () => {
  it("refuses an image with more pixels than maxPixels before anything is stored, naming its dimensions and the limit", async () => {
    const { media, blobs, rows } = await setup({ maxPixels: 199 });
    const refused = expectErr(
      await media.upload({ filename: "wide.png", contentType: "image/png", data: png(20, 10) }),
      "VALIDATION",
    );
    expect(refused.details).toEqual({ reason: "too-many-pixels", width: 20, height: 10, maxPixels: 199 });
    expect(refused.message).toContain("wide.png has 20 x 10 pixels");
    expect(await rows()).toBe(0);
    expect([...blobs.blobs.keys()]).toEqual([]);
  });

  it("stores an image with exactly maxPixels pixels", async () => {
    const { media } = await setup({ maxPixels: 200 });
    expect(
      expectOk(await media.upload({ filename: "wide.png", contentType: "image/png", data: png(20, 10) })).item,
    ).toMatchObject({ width: 20, height: 10 });
  });

  it("checks nothing without maxPixels", async () => {
    expect(configSchema.parse({}).maxPixels).toBeUndefined();
    expect(configSchema.parse({ maxPixels: 52_000_000 }).maxPixels).toBe(52_000_000);
    for (const bad of [0, -1, 1.5, "100"]) expect(configSchema.safeParse({ maxPixels: bad }).success).toBe(false);
    const { media } = await setup();
    expect(
      expectOk(await media.upload({ filename: "huge.png", contentType: "image/png", data: png(4000, 3000) })).created,
    ).toBe(true);
  });

  it("refuses only the image that is too large in an upload of several files, with the details in its entry", async () => {
    const { media } = await setup({ maxPixels: 100 });
    const steps = module.steps!(media);
    const files = [
      { field: "file", filename: "small.png", contentType: "image/png", data: png(10, 10) },
      { field: "file", filename: "wide.png", contentType: "image/png", data: png(20, 10) },
      { field: "file", filename: "other.png", contentType: "image/png", data: png(5, 5) },
    ];
    const ctx = expectOk(await steps.upload(createContext({ trigger: { kind: "http", name: "t" }, files })));
    const result = boundaryCast<{ items: Array<{ filename: string }>; errors: unknown[]; ids: string[] }>(
      ctx.result,
      "host",
    );
    expect(result.items.map((item) => item.filename)).toEqual(["small.png", "other.png"]);
    expect(result.errors).toEqual([
      {
        filename: "wide.png",
        status: 400,
        code: "VALIDATION",
        message: "media/default: wide.png has 20 x 10 pixels, more than the 100 allowed, so it was not stored",
        details: { reason: "too-many-pixels", width: 20, height: 10, maxPixels: 100 },
      },
    ]);
    expect(validateSchema(module.describe!(media).upload.output ?? {}, ctx.result)).toEqual([]);
  });

  it("answers an image stored before the limit was set as the item already there when it is uploaded again", async () => {
    const db = createFakePersistence();
    const blobs = memoryBlobstore();
    const before = await setup({}, db, blobs);
    const stored = expectOk(
      await before.media.upload({ filename: "wide.png", contentType: "image/png", data: png(20, 10) }),
    ).item;
    const after = await setup({ maxPixels: 100 }, db, blobs);
    const again = expectOk(
      await after.media.upload({ filename: "wide.png", contentType: "image/png", data: png(20, 10) }),
    );
    expect(again).toMatchObject({ created: false, item: { id: stored.id } });
  });

  it("does not check uploadWithId, which brings back items that already exist elsewhere", async () => {
    const { media } = await setup({ maxPixels: 100 });
    expect(
      expectOk(await media.uploadWithId(ID, { filename: "wide.png", contentType: "image/png", data: png(20, 10) })).item
        .id,
    ).toBe(ID);
  });

  it("does not refuse an image whose dimensions the header check cannot read", async () => {
    const { media } = await setup({ maxPixels: 1, unstrippableImages: "store" });
    expect(
      expectOk(await media.upload({ filename: "photo.avif", contentType: "image/avif", data: avif() })).created,
    ).toBe(true);
  });
});
