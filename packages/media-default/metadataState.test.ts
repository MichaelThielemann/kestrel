import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { guardStorage, storageVersionOf } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { COLLECTION, createMediaDefault, ITEMS_SCHEMA, type Config, type Media } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { MODULE, STORAGE_VERSION, storage } from "./storage.ts";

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
const gpsExif = (): Uint8Array =>
  bytes(
    "Exif\0\0MM\0*",
    [0, 0, 0, 8, 0, 1, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 0x1a, 0, 0, 0, 0],
    "GPSLatitude-52.5200N",
  );
const sof = bytes([8, 0, 48, 0, 64, 1, 1, 0x11, 0]);
const sos = bytes([1, 1, 0, 0, 63, 0]);
const jpeg = (pixels = 0x34): Uint8Array =>
  bytes([0xff, 0xd8], segment(0xe1, gpsExif()), segment(0xc0, sof), segment(0xda, sos), [0x12, pixels], [0xff, 0xd9]);
const plainJpeg = (pixels = 0x35): Uint8Array =>
  bytes([0xff, 0xd8], segment(0xc0, sof), segment(0xda, sos), [0x12, pixels], [0xff, 0xd9]);
const brokenJpeg = (): Uint8Array => bytes([0xff, 0xd8], [0xff, 0xe1, 0xff, 0xff], "Exif\0\0GPSLatitude");
const avif = (): Uint8Array => bytes([0, 0, 0, 0x18], "ftypavif", [0, 0, 0, 0], "avifmif1", "Exif-GPSLatitude");

function blobstore(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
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
  unstrippableImages: "store",
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 4096,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
};
const quiet: Logger = { step() {}, info() {}, error() {}, warn() {} };

const stateOf = async (db: FakePersistence, id: string): Promise<unknown> =>
  expectOk(await db.findOne<{ id: string; metadataState?: string | null }>(COLLECTION, { id }))?.metadataState ?? null;

async function open(db: FakePersistence, blobs: Blobstore, overrides: Partial<Config> = {}): Promise<Media> {
  return createMediaDefault({ ...CONFIG, ...overrides }, blobs, db, quiet, () => 10);
}

async function boot(
  db: Persistence,
  blobs: Blobstore,
  overrides: Record<string, unknown> = {},
): Promise<ModuleWarningInput[]> {
  const providers = new Map<string, unknown>([
    [BLOBSTORE.name, blobs],
    [PERSISTENCE.name, db],
  ]);
  const instance = await module.setup(configSchema.parse({ allowedTypes: ["*"], ...overrides }), {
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
    const broken = expectOk(
      await media.upload({ filename: "c.jpg", contentType: "image/jpeg", data: brokenJpeg() }),
    ).item;
    const pdf = expectOk(
      await media.upload({ filename: "d.pdf", contentType: "application/pdf", data: bytes("%PDF-1.4") }),
    ).item;
    expect([
      await stateOf(db, cleaned.id),
      await stateOf(db, heic.id),
      await stateOf(db, broken.id),
      await stateOf(db, pdf.id),
    ]).toEqual(["cleaned", "uncleanable", "uncleanable", null]);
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
    const plain = expectOk(
      await legacy.upload({ filename: "b.jpg", contentType: "image/jpeg", data: plainJpeg() }),
    ).item;
    const broken = expectOk(
      await legacy.upload({ filename: "c.jpg", contentType: "image/jpeg", data: brokenJpeg() }),
    ).item;
    const media = await open(db, blobs);
    const outcome = expectOk(await media.stripStored());
    expect(outcome.pending).toBe(0);
    expect([await stateOf(db, dirty.id), await stateOf(db, plain.id), await stateOf(db, broken.id)]).toEqual([
      "cleaned",
      "clean",
      "uncleanable",
    ]);
    const status = expectOk(await media.metadataStatus());
    expect(status.pending).toBe(0);
    expect(status.uncleanable.map((entry) => entry.id)).toEqual([broken.id]);
  });
});

describe("stored originals without a state", () => {
  const row = (id: string, contentType: string, name: string, state?: string) => ({
    id,
    filename: name,
    folder: "",
    location: name,
    contentType,
    size: 1,
    key: `media/${id}/${name}`,
    checksum: null,
    status: "ready",
    createdAt: 1,
    updatedAt: 1,
    provenance: { origin: "unknown" },
    ...(state === undefined ? {} : { metadataState: state }),
  });

  it("count as pending for a type that can be cleaned and as uncleanable for one that cannot, written after the column exists", async () => {
    const db = createFakePersistence();
    const media = await open(db, blobstore());
    for (const [id, type, name] of [
      ["a1", "image/jpeg", "a.jpg"],
      ["b2", "image/png", "b.png"],
      ["c3", "image/avif", "c.avif"],
      ["d4", "application/pdf", "d.pdf"],
    ] as const) {
      expectOk(await db.createOne(COLLECTION, row(id, type, name)));
    }
    expectOk(await db.createOne(COLLECTION, row("e5", "image/jpeg", "e.jpg", "cleaned")));
    const status = expectOk(await media.metadataStatus());
    expect(status.pending).toBe(2);
    expect(status.uncleanable.map((entry) => entry.id)).toEqual(["c3"]);
  });

  it("are not counted as pending while stripping is off", async () => {
    const db = createFakePersistence();
    const media = await open(db, blobstore(), { stripImageMetadata: false });
    expectOk(await db.createOne(COLLECTION, row("a1", "image/jpeg", "a.jpg")));
    expect(expectOk(await media.metadataStatus())).toEqual({ pending: 0, uncleanable: [] });
  });

  it("make a table of a 6.x release boot under the default check, warn with the count, and end with media.stripStored", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    const blobs = blobstore();
    const sixSchema = Object.fromEntries(Object.entries(ITEMS_SCHEMA).filter(([name]) => name !== "metadataState"));
    expectOk(await db.ensureCollection(COLLECTION, sixSchema));
    for (const [id, name, data] of [
      ["a1", "a.jpg", jpeg()],
      ["b2", "b.jpg", plainJpeg()],
    ] as const) {
      expectOk(await blobs.put(`media/${id}/${name}`, data));
      expectOk(await db.createOne(COLLECTION, row(id, "image/jpeg", name)));
    }
    expectOk(await db.createOne(COLLECTION, row("c3", "application/pdf", "c.pdf")));
    expectOk(await guardStorage(storage(), { db, blobs, mode: "check" }));
    expect(expectOk(await storageVersionOf(db, MODULE))).toMatchObject({ version: STORAGE_VERSION });
    expect(STORAGE_VERSION).toBe("6.0.0");

    const first = await boot(db, blobs);
    expect(first.map((w) => w.check)).toEqual(["metadata-pending"]);
    expect(first[0]!.message).toContain("2 stored original(s)");

    const outcome = expectOk(await (await createMediaDefault({ ...CONFIG }, blobs, db, quiet, () => 10)).stripStored());
    expect(outcome.pending).toBe(0);
    expect(await boot(db, blobs)).toEqual([]);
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
    expect(first[0]!.message).toMatch(/stays counted until its bytes are put back or it is trashed$/);
    expect(first[0]!.hint).toBe(
      'media.stripStored removes that metadata from the originals for good; back them up if no other copy exists, then run it behind authz.require:media.manage until pending in its answer is 0 or counts only the items whose reason in failed is missing or not-as-recorded, which stay in it until their original is put right (docs/upgrading.md, "6.x → 7.0 › Media and images")',
    );
    expectOk(await (await open(db, blobs)).stripStored());
    expect(await boot(db, blobs)).toEqual([]);
  });

  it("report originals that cannot be cleaned apart with their ids while unstrippableImages is reject, and never on a fresh installation", async () => {
    expect(await boot(createFakePersistence(), blobstore())).toEqual([]);
    expect(await boot(createFakePersistence(), blobstore(), { unstrippableImages: "store" })).toEqual([]);
    const db = createFakePersistence();
    const blobs = blobstore();
    const media = await open(db, blobs);
    const heic = expectOk(await media.upload({ filename: "b.avif", contentType: "image/avif", data: avif() })).item;
    const warnings = await boot(db, blobs);
    expect(warnings.map((w) => w.check)).toEqual(["metadata-uncleanable"]);
    expect(warnings[0]!.message).toContain(heic.id);
    expect(warnings[0]!.message).toContain("unstrippableImages");
    expect(warnings[0]!.message).toMatch(new RegExp(`cannot be removed: ${heic.id} \\(b\\.avif\\)$`));
    expect(warnings[0]!.hint).toBe(
      'to delete the old files for good, save each again as JPEG or PNG, upload it and point its pages at the new item, then trash and purge the old one (docs/upgrading.md, "6.x → 7.0 › Media and images")',
    );
  });

  it("raise no warning about originals that cannot be cleaned while unstrippableImages is store, and raise it again under reject", async () => {
    const db = createFakePersistence();
    const blobs = blobstore();
    const media = await open(db, blobs);
    expectOk(await media.upload({ filename: "b.avif", contentType: "image/avif", data: avif() }));
    expect(await boot(db, blobs, { unstrippableImages: "store" })).toEqual([]);
    expect((await boot(db, blobs, { unstrippableImages: "reject" })).map((w) => w.check)).toEqual([
      "metadata-uncleanable",
    ]);
  });

  it("do not call an original whose bytes are missing metadata that cannot be removed", async () => {
    const db = createFakePersistence();
    const blobs = blobstore();
    const legacy = await open(db, blobs, { stripImageMetadata: false });
    const item = expectOk(await legacy.upload({ filename: "a.jpg", contentType: "image/jpeg", data: jpeg() })).item;
    expectOk(await blobs.remove(`media/${item.id}/a.jpg`));
    const media = await open(db, blobs);
    const outcome = expectOk(await media.stripStored());
    expect(outcome.failed.map((f) => f.id)).toEqual([item.id]);
    expect(await stateOf(db, item.id)).toBe("pending");
    expect(expectOk(await media.metadataStatus())).toEqual({ pending: 1, uncleanable: [] });
    expect((await boot(db, blobs)).map((w) => w.check)).toEqual(["metadata-pending"]);
    expectOk(await media.trash([item.id]));
    expect(expectOk(await media.metadataStatus())).toEqual({ pending: 0, uncleanable: [] });
    expect(await boot(db, blobs)).toEqual([]);
  });
});
