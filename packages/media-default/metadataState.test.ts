import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { blobOpsOf, runShapeMigrations } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakePersistence, type FakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { COLLECTION, createMediaDefault, type Config, type Media } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { METADATA_STATE, storage } from "./storage.ts";

const enc = new TextEncoder();
const bytes = (...parts: Array<number[] | string>): Uint8Array => Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...enc.encode(p)] : p)));
const segment = (marker: number, payload: Uint8Array): number[] => [0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff, ...payload];
const gpsExif = (): Uint8Array => bytes("Exif\0\0MM\0*", [0, 0, 0, 8, 0, 1, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 0x1a, 0, 0, 0, 0], "GPSLatitude-52.5200N");
const sof = bytes([8, 0, 48, 0, 64, 1, 1, 0x11, 0]);
const sos = bytes([1, 1, 0, 0, 63, 0]);
const jpeg = (pixels = 0x34): Uint8Array => bytes([0xff, 0xd8], segment(0xe1, gpsExif()), segment(0xc0, sof), segment(0xda, sos), [0x12, pixels], [0xff, 0xd9]);
const plainJpeg = (pixels = 0x35): Uint8Array => bytes([0xff, 0xd8], segment(0xc0, sof), segment(0xda, sos), [0x12, pixels], [0xff, 0xd9]);
const brokenJpeg = (): Uint8Array => bytes([0xff, 0xd8], [0xff, 0xe1, 0xff, 0xff], "Exif\0\0GPSLatitude");
const avif = (): Uint8Array => bytes([0, 0, 0, 0x18], "ftypavif", [0, 0, 0, 0], "avifmif1", "Exif-GPSLatitude");

function blobstore(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    async put(key, data) { blobs.set(key, data); return ok(); },
    async get(key) { return ok(blobs.get(key) ?? null); },
    async remove(key) { blobs.delete(key); return ok(); },
    async move(from, to) { const b = blobs.get(from); if (b) { blobs.set(to, b); blobs.delete(from); } return ok(); },
    async list(prefix) { return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.byteLength }))); },
  };
}

const CONFIG: Config = { unstrippableImages: "store", allowedTypes: ["*"], deniedTypes: [], maxBytes: 4096, locales: [], prefix: "media/", publicPath: "/media", uploadStaleAfterMs: 900000, anonymousList: "ids" };
const quiet: Logger = { step() {}, info() {}, error() {}, warn() {} };

const stateOf = async (db: FakePersistence, id: string): Promise<unknown> => expectOk(await db.findOne<{ id: string; metadataState?: string | null }>(COLLECTION, { id }))?.metadataState ?? null;

async function open(db: FakePersistence, blobs: Blobstore, overrides: Partial<Config> = {}): Promise<Media> {
  return createMediaDefault({ ...CONFIG, ...overrides }, blobs, db, quiet, () => 10);
}

async function boot(db: FakePersistence, blobs: Blobstore): Promise<ModuleWarningInput[]> {
  const providers = new Map<string, unknown>([[BLOBSTORE.name, blobs], [PERSISTENCE.name, db]]);
  const instance = await module.setup(configSchema.parse({ allowedTypes: ["*"], storageMigrations: "apply" }), {
    get: <T>(contract: { name: string }): T => boundaryCast<T>(providers.get(contract.name), "host"),
    find: () => undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  });
  const reported: ModuleWarningInput[] = [];
  module.attach?.(instance, {
    describe: () => boundaryCast<ReturnType<Parameters<Media["attach"]>[0]["describe"]>>({ pipelines: [] }, "host"),
    observe: () => () => {},
    health: () => ({ ok: true, restartRequired: false, modules: [] }),
    warn: (warning) => reported.push(warning),
  });
  return reported;
}

describe("the cleaning state of stored originals", () => {
  it("is set by an upload: cleaned, uncleanable for what cannot be cleaned, pending while stripping is off, none for other types", async () => {
    const db = createFakePersistence();
    const media = await open(db, blobstore());
    const cleaned = expectOk(await media.upload({ filename: "a.jpg", contentType: "image/jpeg", data: jpeg() })).item;
    const heic = expectOk(await media.upload({ filename: "b.avif", contentType: "image/avif", data: avif() })).item;
    const broken = expectOk(await media.upload({ filename: "c.jpg", contentType: "image/jpeg", data: brokenJpeg() })).item;
    const pdf = expectOk(await media.upload({ filename: "d.pdf", contentType: "application/pdf", data: bytes("%PDF-1.4") })).item;
    expect([await stateOf(db, cleaned.id), await stateOf(db, heic.id), await stateOf(db, broken.id), await stateOf(db, pdf.id)]).toEqual(["cleaned", "uncleanable", "uncleanable", null]);
    const off = await open(createFakePersistence(), blobstore(), { stripImageMetadata: false });
    expect(expectOk(await off.metadataStatus())).toEqual({ pending: 0, uncleanable: [] });
  });

  it("is pending for a file stored with stripping off, and counts in the status once stripping is on", async () => {
    const db = createFakePersistence();
    const blobs = blobstore();
    const legacy = await open(db, blobs, { stripImageMetadata: false });
    const item = expectOk(await legacy.upload({ filename: "a.jpg", contentType: "image/jpeg", data: jpeg() })).item;
    expect(await stateOf(db, item.id)).toBe("pending");
    const media = await open(db, blobs);
    expect(expectOk(await media.metadataStatus())).toEqual({ pending: 1, uncleanable: [] });
  });

  it("is settled by media.stripStored: cleaned, clean or uncleanable, and the pending count ends", async () => {
    const db = createFakePersistence();
    const blobs = blobstore();
    const legacy = await open(db, blobs, { stripImageMetadata: false });
    const dirty = expectOk(await legacy.upload({ filename: "a.jpg", contentType: "image/jpeg", data: jpeg() })).item;
    const plain = expectOk(await legacy.upload({ filename: "b.jpg", contentType: "image/jpeg", data: plainJpeg() })).item;
    const broken = expectOk(await legacy.upload({ filename: "c.jpg", contentType: "image/jpeg", data: brokenJpeg() })).item;
    const media = await open(db, blobs);
    const outcome = expectOk(await media.stripStored());
    expect(outcome.pending).toBe(0);
    expect([await stateOf(db, dirty.id), await stateOf(db, plain.id), await stateOf(db, broken.id)]).toEqual(["cleaned", "clean", "uncleanable"]);
    const status = expectOk(await media.metadataStatus());
    expect(status.pending).toBe(0);
    expect(status.uncleanable.map((entry) => entry.id)).toEqual([broken.id]);
  });
});

describe("the storage migration media-default:metadata-state", () => {
  async function oldRows(db: FakePersistence): Promise<void> {
    const row = (id: string, contentType: string, key: string) => ({ id, filename: key, folder: "", location: key, contentType, size: 1, key: `media/${id}/${key}`, checksum: null, status: "ready", createdAt: 1, updatedAt: 1, provenance: { origin: "unknown" } });
    for (const [id, type, name] of [["a1", "image/jpeg", "a.jpg"], ["b2", "image/png", "b.png"], ["c3", "image/avif", "c.avif"], ["d4", "application/pdf", "d.pdf"]] as const) {
      expectOk(await db.createOne(COLLECTION, row(id, type, name)));
    }
  }

  it("marks stored JPEG, PNG, WebP and GIF rows pending and AVIF, HEIC, HEIF, TIFF and JPEG XL rows uncleanable, without touching a blob", async () => {
    const db = createFakePersistence();
    const blobs = blobstore();
    await open(db, blobs);
    await oldRows(db);
    const planned = expectOk(await runShapeMigrations({ storages: [storage()], db, blobs, apply: false, blobWrites: false }));
    const run = planned.modules[0]!.migrations.find((m) => m.id === METADATA_STATE)!;
    expect(run.detected.pending).toBe(3);
    const applied = expectOk(await runShapeMigrations({ storages: [storage()], db, blobs, apply: true, blobWrites: false }));
    expect(applied.modules[0]!.migrations.find((m) => m.id === METADATA_STATE)!.outcome!.counts).toEqual({ pending: 2, uncleanable: 1 });
    expect([await stateOf(db, "a1"), await stateOf(db, "b2"), await stateOf(db, "c3"), await stateOf(db, "d4")]).toEqual(["pending", "pending", "uncleanable", null]);
    const migration = storage().migrations.find((m) => m.id === METADATA_STATE)!;
    const ctx = { db, blobs, blobOps: blobOpsOf(blobs), answers: {}, now: () => 1 };
    expect(expectOk(await migration.detect(ctx)).pending).toBe(0);
  });
});

describe("the boot warnings about stored originals", () => {
  it("name the count and the step while originals wait, and end after a completed pass", async () => {
    const db = createFakePersistence();
    const blobs = blobstore();
    const legacy = await open(db, blobs, { stripImageMetadata: false });
    expectOk(await legacy.upload({ filename: "a.jpg", contentType: "image/jpeg", data: jpeg() }));
    expectOk(await legacy.upload({ filename: "b.jpg", contentType: "image/jpeg", data: jpeg(0x40) }));
    const first = await boot(db, blobs);
    expect(first.map((w) => w.check)).toEqual(["metadata-pending"]);
    expect(first[0]!.message).toContain("2 stored original(s)");
    expect(first[0]!.message).toContain("media.stripStored");
    expectOk(await (await open(db, blobs)).stripStored());
    expect(await boot(db, blobs)).toEqual([]);
  });

  it("report originals that cannot be cleaned apart with their ids, and never on a fresh installation", async () => {
    expect(await boot(createFakePersistence(), blobstore())).toEqual([]);
    const db = createFakePersistence();
    const blobs = blobstore();
    const media = await open(db, blobs);
    const heic = expectOk(await media.upload({ filename: "b.avif", contentType: "image/avif", data: avif() })).item;
    const warnings = await boot(db, blobs);
    expect(warnings.map((w) => w.check)).toEqual(["metadata-uncleanable"]);
    expect(warnings[0]!.message).toContain(heic.id);
  });
});
