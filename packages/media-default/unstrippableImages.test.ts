import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { createMediaDefault, type Config } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const enc = new TextEncoder();
const bytes = (...parts: Array<number[] | string>): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...enc.encode(p)] : p)));
const segment = (marker: number, payload: Uint8Array): number[] => [
  0xff,
  marker,
  (payload.length + 2) >> 8,
  (payload.length + 2) & 0xff,
  ...payload,
];

const avif = (): Uint8Array => bytes([0, 0, 0, 0x18], "ftypavif", [0, 0, 0, 0], "avifmif1", "Exif-GPSLatitude");
const heic = (): Uint8Array => bytes([0, 0, 0, 0x18], "ftypheic", [0, 0, 0, 0], "heicmif1", "Exif-GPSLatitude");
const tiff = (): Uint8Array => bytes("II*\0", [8, 0, 0, 0, 0, 0], "GPSLatitude");
const jxl = (): Uint8Array => bytes([0xff, 0x0a], "GPSLatitude");
const ico = (): Uint8Array => bytes([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0], "icon");
const bmp = (): Uint8Array => bytes("BM", new Array<number>(40).fill(0), "pixels");
const svg = (): Uint8Array => bytes('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>');
const brokenJpeg = (): Uint8Array => bytes([0xff, 0xd8], [0xff, 0xe1, 0xff, 0xff], "Exif\0\0GPSLatitude");
const goodJpeg = (): Uint8Array =>
  bytes(
    [0xff, 0xd8],
    segment(0xc0, bytes([8, 0, 48, 0, 64, 1, 1, 0x11, 0])),
    segment(0xda, bytes([1, 1, 0, 0, 63, 0])),
    [0x12, 0x34],
    [0xff, 0xd9],
  );

function fakeBlobstore(): Blobstore & { blobs: Map<string, Uint8Array> } {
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
      if (b) {
        blobs.set(to, b);
        blobs.delete(from);
      }
      return ok();
    },
    async list(prefix) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.byteLength })));
    },
  };
}

const CONFIG: Config = {
  unstrippableImages: "reject",
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 4096,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  publicCopy: { prefix: "site/" },
};

async function setup(overrides: Partial<Config> = {}) {
  const blobs = fakeBlobstore();
  const warnings: string[] = [];
  const logger: Logger = { step() {}, info() {}, error() {}, warn: (m) => warnings.push(m) };
  const media = await createMediaDefault({ ...CONFIG, ...overrides }, blobs, createFakePersistence(), logger, () => 7);
  return { media, blobs: blobs.blobs, warnings };
}

describe("unstrippableImages", () => {
  it("defaults to reject in the config schema and takes only reject or store", () => {
    expect(configSchema.parse({}).unstrippableImages).toBe("reject");
    expect(configSchema.parse({ unstrippableImages: "store" }).unstrippableImages).toBe("store");
    expect(configSchema.parse({ unstrippableImages: "reject" }).unstrippableImages).toBe("reject");
    expect(configSchema.safeParse({ unstrippableImages: "keep" }).success).toBe(false);
  });

  it.each([
    ["AVIF", "image/avif", avif],
    ["HEIC", "image/heic", heic],
    ["TIFF", "image/tiff", tiff],
    ["JPEG XL", "image/jxl", jxl],
  ])("refuses %s with UNSUPPORTED and stores nothing", async (_name, contentType, make) => {
    const { media, blobs } = await setup();
    const error = expectErr(await media.upload({ filename: "photo", contentType, data: make() }), "UNSUPPORTED");
    expect(error.status).toBe(415);
    expect(blobs.size).toBe(0);
    expect(expectOk(await media.list()).total).toBe(0);
  });

  it("refuses a file by what its bytes are, whatever type it was declared as", async () => {
    const { media, blobs } = await setup();
    expectErr(await media.upload({ filename: "photo.jpg", contentType: "image/jpeg", data: avif() }), "UNSUPPORTED");
    expectErr(
      await media.upload({ filename: "photo.bin", contentType: "application/octet-stream", data: avif() }),
      "UNSUPPORTED",
    );
    expect(blobs.size).toBe(0);
  });

  it("refuses a JPEG whose segment length runs past the end of the file", async () => {
    const { media, blobs } = await setup();
    expectErr(
      await media.upload({ filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() }),
      "UNSUPPORTED",
    );
    expect(blobs.size).toBe(0);
  });

  it("tells an editor what happened, and names what to do and the switch for the operator in the hint", async () => {
    const { media } = await setup();
    const avifError = expectErr(
      await media.upload({ filename: "holiday.avif", contentType: "image/avif", data: avif() }),
      "UNSUPPORTED",
    );
    expect(avifError.message).toContain("holiday.avif");
    expect(avifError.hint).toMatch(/convert it to JPEG or PNG/);
    expect(avifError.hint).toContain('unstrippableImages to "store"');
    const brokenError = expectErr(
      await media.upload({ filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() }),
      "UNSUPPORTED",
    );
    expect(brokenError.message).toMatch(/could not be read to its end/);
    expect(brokenError.hint).toMatch(/JPEG, PNG, WebP or GIF/);
    expect(brokenError.hint).toContain('unstrippableImages to "store"');
  });

  it("names the refusal in details: the sniffed format of an unsupported image, or an unreadable one", async () => {
    const { media } = await setup();
    expect(
      expectErr(
        await media.upload({ filename: "holiday.avif", contentType: "image/avif", data: avif() }),
        "UNSUPPORTED",
      ).details,
    ).toEqual({ reason: "metadata-format", format: "image/avif" });
    expect(
      expectErr(await media.upload({ filename: "photo.jpg", contentType: "image/jpeg", data: tiff() }), "UNSUPPORTED")
        .details,
    ).toEqual({ reason: "metadata-format", format: "image/tiff" });
    expect(
      expectErr(
        await media.upload({ filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() }),
        "UNSUPPORTED",
      ).details,
    ).toEqual({ reason: "metadata-unreadable" });
  });

  it.each([
    ["ICO", "image/x-icon", ico],
    ["BMP", "image/bmp", bmp],
    ["SVG", "image/svg+xml", svg],
    ["JPEG", "image/jpeg", goodJpeg],
  ])("accepts %s", async (_name, contentType, make) => {
    const { media } = await setup({ deniedTypes: [] });
    expect(expectOk(await media.upload({ filename: "file", contentType, data: make() })).created).toBe(true);
  });

  it("accepts a declared image whose bytes no format recognises", async () => {
    const { media } = await setup();
    expect(
      expectOk(await media.upload({ filename: "x.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]) }))
        .created,
    ).toBe(true);
  });

  it('stores such files as sent with unstrippableImages: "store"', async () => {
    const { media, blobs, warnings } = await setup({ unstrippableImages: "store" });
    const source = avif();
    const item = expectOk(await media.upload({ filename: "photo.avif", contentType: "image/avif", data: source })).item;
    expect([...blobs.get(item.key)!]).toEqual([...source]);
    const broken = expectOk(
      await media.upload({ filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() }),
    ).item;
    expect([...blobs.get(broken.key)!]).toEqual([...brokenJpeg()]);
    expect(warnings.some((w) => w.includes("broken.jpg could not be read to its end, so it is stored as sent"))).toBe(
      true,
    );
  });

  it("answers an upload of a file that is already stored with the stored item, also with reject", async () => {
    const blobs = fakeBlobstore();
    const db = createFakePersistence();
    const logger: Logger = { step() {}, info() {}, error() {}, warn() {} };
    const lenient = await createMediaDefault({ ...CONFIG, unstrippableImages: "store" }, blobs, db, logger, () => 7);
    const stored = expectOk(await lenient.upload({ filename: "photo.avif", contentType: "image/avif", data: avif() }));
    const strict = await createMediaDefault(CONFIG, blobs, db, logger, () => 8);
    const again = expectOk(await strict.upload({ filename: "photo.avif", contentType: "image/avif", data: avif() }));
    expect(again.created).toBe(false);
    expect(again.item.id).toBe(stored.item.id);
    expectErr(await strict.upload({ filename: "other.avif", contentType: "image/avif", data: avif() }), "UNSUPPORTED");
  });

  it("refuses such files with the schema default", async () => {
    const { media } = await setup({ unstrippableImages: configSchema.parse({}).unstrippableImages });
    expectErr(await media.upload({ filename: "photo.avif", contentType: "image/avif", data: avif() }), "UNSUPPORTED");
  });

  it("refuses such files when the config leaves the field out", async () => {
    const withoutField: Config = { ...CONFIG };
    delete withoutField.unstrippableImages;
    const media = await createMediaDefault(
      withoutField,
      fakeBlobstore(),
      createFakePersistence(),
      { step() {}, info() {}, error() {}, warn() {} },
      () => 7,
    );
    expectErr(await media.upload({ filename: "photo.avif", contentType: "image/avif", data: avif() }), "UNSUPPORTED");
  });

  it("does not look at the format while stripImageMetadata is off", async () => {
    const { media } = await setup({ stripImageMetadata: false });
    expect(
      expectOk(await media.upload({ filename: "photo.avif", contentType: "image/avif", data: avif() })).created,
    ).toBe(true);
    expect(
      expectOk(await media.upload({ filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() })).created,
    ).toBe(true);
  });

  it("answers a refused file in a batch as an entry of errors and stores the others", async () => {
    const blobs = fakeBlobstore();
    const media = await createMediaDefault(
      CONFIG,
      blobs,
      createFakePersistence(),
      { step() {}, info() {}, error() {}, warn() {} },
      () => 7,
    );
    const steps = module.steps!(media);
    const files: Context["files"] = [
      { field: "file", filename: "photo.avif", contentType: "image/avif", data: avif() },
      { field: "file", filename: "ok.jpg", contentType: "image/jpeg", data: goodJpeg() },
    ];
    const ctx = expectOk(
      await steps.upload(createContext({ trigger: { kind: "http", name: "t" }, payload: {}, files })),
    );
    const result = boundaryCast<{
      items: Array<{ filename: string }>;
      errors: Array<{ filename: string; status: number; code: string; details?: unknown }>;
    }>(ctx.result, "host");
    expect(result.items.map((i) => i.filename)).toEqual(["ok.jpg"]);
    expect(result.errors).toEqual([
      {
        filename: "photo.avif",
        status: 415,
        code: "UNSUPPORTED",
        details: { reason: "metadata-format", format: "image/avif" },
        message:
          "media/default: photo.avif is an AVIF image and its metadata, such as the place it was taken, cannot be removed, so it was not stored",
      },
    ]);
  });
});
