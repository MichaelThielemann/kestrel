import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { COLLECTION, createMediaDefault, type Config, type Media } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { exifOrientation } from "./stripMetadata.ts";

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
const gpsExif = (orientation: number): Uint8Array =>
  bytes(
    "Exif\0\0MM\0*",
    [
      0,
      0,
      0,
      8,
      0,
      2,
      0x01,
      0x12,
      0,
      3,
      0,
      0,
      0,
      1,
      0,
      orientation,
      0,
      0,
      0x88,
      0x25,
      0,
      4,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      0x26,
      0,
      0,
      0,
      0,
    ],
    "GPSLatitude-52.5200N",
  );

function jpeg(orientation = 1, pixels = 0x34): Uint8Array {
  const sof = bytes([8, 0, 48, 0, 64, 1, 1, 0x11, 0]);
  const sos = bytes([1, 1, 0, 0, 63, 0]);
  return bytes(
    [0xff, 0xd8],
    segment(0xe1, gpsExif(orientation)),
    segment(0xc0, sof),
    segment(0xda, sos),
    [0x12, pixels],
    [0xff, 0xd9],
  );
}

function jpegWithoutMetadata(height: number): Uint8Array {
  const sof = bytes([8, 0, height, 0, 64, 1, 1, 0x11, 0]);
  const sos = bytes([1, 1, 0, 0, 63, 0]);
  return bytes([0xff, 0xd8], segment(0xc0, sof), segment(0xda, sos), [0x12, 0x34], [0xff, 0xd9]);
}

const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const pngChunk = (type: string, data: number[]): number[] => [...u32(data.length), ...bytes(type), ...data, 0, 0, 0, 0];

function png(): Uint8Array {
  return bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk("IHDR", [...u32(16), ...u32(8), 8, 2, 0, 0, 0]),
    pngChunk("tEXt", [...bytes("Comment\0GPSLatitude-52.5200N")]),
    pngChunk("IDAT", [1, 2, 3, 4]),
    pngChunk("IEND", []),
  );
}

const containsGps = (data: Uint8Array): boolean => Buffer.from(data).includes("GPSLatitude");
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

interface Store extends Blobstore {
  blobs: Map<string, Uint8Array>;
  puts: string[];
  failPut: (key: string) => boolean;
}

function store(): Store {
  const blobs = new Map<string, Uint8Array>();
  const self: Store = {
    blobs,
    puts: [],
    failPut: () => false,
    async put(key, data) {
      if (self.failPut(key)) return err(failure("TRANSIENT", `cannot write ${key}`));
      self.puts.push(key);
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

const CONFIG: Config = {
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
const quiet: Logger = { step() {}, info() {}, error() {}, warn() {} };

interface Env {
  blobs: Store;
  db: FakePersistence;
  legacy: Media;
  media: Media;
}

async function setup(overrides: Partial<Config> = {}): Promise<Env> {
  const blobs = store();
  const db = createFakePersistence();
  const legacy = await createMediaDefault(
    { ...CONFIG, ...overrides, stripImageMetadata: false },
    blobs,
    db,
    quiet,
    () => 10,
  );
  const media = await createMediaDefault({ ...CONFIG, ...overrides }, blobs, db, quiet, () => 20);
  return { blobs, db, legacy, media };
}

async function legacyUpload(env: Env, filename: string, contentType: string, data: Uint8Array) {
  return expectOk(await env.legacy.upload({ filename, contentType, data })).item;
}

const copyKeyOf = (id: string, name: string): string => `site/media/${id}/${name}`;

describe("media.stripStored on the stored originals", () => {
  it("rewrites the original and its public copy without the metadata and records the new size and checksum", async () => {
    const env = await setup();
    const source = jpeg(6);
    const before = await legacyUpload(env, "photo.jpg", "image/jpeg", source);
    expect(containsGps(env.blobs.blobs.get(before.key)!)).toBe(true);
    expect(containsGps(env.blobs.blobs.get(copyKeyOf(before.id, before.filename))!)).toBe(true);

    const outcome = expectOk(await env.media.stripStored());

    expect(outcome.ids).toEqual([before.id]);
    expect(outcome.unchanged).toEqual([]);
    expect(outcome.failed).toEqual([]);
    expect(outcome.counts).toEqual({ scanned: 1, changed: 1, unchanged: 0, failed: 0 });
    expect(outcome.next).toBeNull();
    const stored = env.blobs.blobs.get(before.key)!;
    const copy = env.blobs.blobs.get(copyKeyOf(before.id, before.filename))!;
    expect(containsGps(stored)).toBe(false);
    expect(containsGps(copy)).toBe(false);
    expect(exifOrientation(stored)).toBe(6);
    const after = expectOk(await env.media.get(before.id))!;
    expect(after.size).toBe(stored.byteLength);
    expect(after.size).toBeLessThan(source.byteLength);
    expect(after.checksum).toBe(sha(stored));
    expect(after.sourceChecksum).toBe(sha(source));
    expect(after.updatedAt).toBe(20);
    expect({ width: after.width, height: after.height }).toEqual({ width: before.width, height: before.height });
  });

  it("names the checksums before and after, since both show the same picture", async () => {
    const env = await setup();
    const source = jpeg();
    const { id, key } = await legacyUpload(env, "photo.jpg", "image/jpeg", source);
    expect(expectOk(await env.media.checksumsOf([id]))).toEqual([{ id, checksums: [sha(source)], replaced: false }]);
    expectOk(await env.media.stripStored());
    expect(expectOk(await env.media.checksumsOf([id]))).toEqual([
      { id, checksums: [sha(env.blobs.blobs.get(key)!), sha(source)], replaced: false },
    ]);
  });

  it("answers the file that was uploaded originally as the item that is already there", async () => {
    const env = await setup();
    const source = jpeg();
    const before = await legacyUpload(env, "photo.jpg", "image/jpeg", source);
    expectOk(await env.media.stripStored());
    const again = expectOk(await env.media.upload({ filename: "photo.jpg", contentType: "image/jpeg", data: source }));
    expect(again.created).toBe(false);
    expect(again.item.id).toBe(before.id);
  });

  it("leaves an item alone that a replacement holds, and takes it again once the claim has lapsed", async () => {
    const env = await setup({ replaceOriginals: true });
    const before = await legacyUpload(env, "photo.jpg", "image/jpeg", jpeg(6));
    expectOk(
      await env.db.updateMany(COLLECTION, { id: before.id }, { replaceClaim: "someone", replaceUntil: 20 + 500 }),
    );

    const held = expectOk(await env.media.stripStored());
    expect(held.counts).toMatchObject({ failed: 1, changed: 0 });
    expect(held.failed[0]?.message).toContain("is being replaced or has just changed");
    expect(containsGps(env.blobs.blobs.get(before.key)!)).toBe(true);

    expectOk(await env.db.updateMany(COLLECTION, { id: before.id }, { replaceUntil: 20 }));
    expect(expectOk(await env.media.stripStored()).ids).toEqual([before.id]);
    expect(containsGps(env.blobs.blobs.get(before.key)!)).toBe(false);
    const row = expectOk(
      await env.db.findOne<{ id: string; replaceClaim?: string | null; replaceUntil?: number | null }>(COLLECTION, {
        id: before.id,
      }),
    );
    expect(row).toMatchObject({ replaceClaim: null, replaceUntil: null });
  });

  it("leaves an item to media.replace whose stored original is not the one the row records", async () => {
    const env = await setup({ replaceOriginals: true });
    const first = jpeg(6);
    const before = await legacyUpload(env, "photo.jpg", "image/jpeg", first);
    const stored = jpeg(1, 0x56);
    expectOk(await env.blobs.put(before.key, stored, { contentType: "image/jpeg" }));
    const lapsed = { replaceClaim: "someone", replaceUntil: 20 };
    expectOk(await env.db.updateMany(COLLECTION, { id: before.id }, lapsed));

    const outcome = expectOk(await env.media.stripStored());

    expect(outcome.counts).toMatchObject({ failed: 1, changed: 0 });
    expect(outcome.failed[0]).toMatchObject({ id: before.id, reason: "not-as-recorded" });
    expect(sha(env.blobs.blobs.get(before.key)!)).toBe(sha(stored));
    expect(expectOk(await env.db.findOne(COLLECTION, { id: before.id }))).toMatchObject({
      checksum: before.checksum,
      sourceChecksum: null,
      ...lapsed,
    });
    const again = await env.media.replace(before.id, { filename: "photo.jpg", contentType: "image/jpeg", data: first });
    expect(expectOk(again)?.replaced).toBe(true);
    expect(containsGps(env.blobs.blobs.get(before.key)!)).toBe(false);
  });

  it("leaves a picture of other dimensions alone that was put in place of an original without metadata by hand", async () => {
    const env = await setup();
    const { id, key, checksum } = await legacyUpload(env, "photo.jpg", "image/jpeg", jpeg());
    const taller = jpegWithoutMetadata(24);
    expectOk(await env.blobs.put(key, taller, { contentType: "image/jpeg" }));
    const outcome = expectOk(await env.media.stripStored());
    expect(outcome).toMatchObject({ ids: [], failed: [{ id, reason: "not-as-recorded" }], pending: 1 });
    expect(expectOk(await env.media.get(id))).toMatchObject({ checksum, sourceChecksum: null, height: 48 });
  });

  it("repairs the row of a rewritten item that has no dimensions, as of a JPEG with stray bytes between its segments", async () => {
    const env = await setup();
    const source = jpeg();
    const stray = bytes([...source.subarray(0, 2)], [0], [...source.subarray(2)]);
    const { id, key, width, height } = await legacyUpload(env, "photo.jpg", "image/jpeg", stray);
    expect([width, height]).toEqual([null, null]);
    const cleaned = jpegWithoutMetadata(48);
    expectOk(await env.blobs.put(key, cleaned, { contentType: "image/jpeg" }));
    expect(expectOk(await env.media.stripStored())).toMatchObject({ ids: [id], failed: [], pending: 0 });
    expect(expectOk(await env.media.get(id))).toMatchObject({ checksum: sha(cleaned), size: cleaned.byteLength });
  });

  it("finishes a run that stopped after it wrote the original and before it recorded it", async () => {
    const env = await setup();
    const source = jpeg(6);
    const before = await legacyUpload(env, "photo.jpg", "image/jpeg", source);
    const put = env.blobs.put.bind(env.blobs);
    let reached = (): void => undefined;
    const stopped = new Promise<void>((resolve) => (reached = resolve));
    env.blobs.put = async (key, ...rest) => {
      const written = await put(key, ...rest);
      if (key !== before.key) return written;
      reached();
      return new Promise(() => undefined);
    };
    void env.media.stripStored();
    await stopped;
    env.blobs.put = put;
    expectOk(await env.db.updateMany(COLLECTION, { id: before.id }, { replaceUntil: 20 }));

    expect(expectOk(await env.media.stripStored())).toMatchObject({ ids: [before.id], failed: [] });

    expect(expectOk(await env.db.findOne(COLLECTION, { id: before.id }))).toMatchObject({
      checksum: sha(env.blobs.blobs.get(before.key)!),
      sourceChecksum: sha(source),
      replaceClaim: null,
    });
  });

  it("writes none of its bytes over a replacement that finished after it read the original", async () => {
    const env = await setup({ replaceOriginals: true });
    const before = await legacyUpload(env, "photo.jpg", "image/jpeg", jpeg(6));
    const replacement = jpeg(1, 0x56);
    const get = env.blobs.get.bind(env.blobs);
    let raced = false;
    env.blobs.get = async (key) => {
      const read = await get(key);
      if (!raced && key === before.key) {
        raced = true;
        expect(
          expectOk(
            await env.media.replace(before.id, { filename: "photo.jpg", contentType: "image/jpeg", data: replacement }),
          )?.replaced,
        ).toBe(true);
      }
      return read;
    };

    const outcome = expectOk(await env.media.stripStored());
    expect(outcome.counts).toMatchObject({ failed: 1, changed: 0 });
    expect(outcome.failed[0]?.message).toContain("is being replaced or has just changed");
    expect(Buffer.from(env.blobs.blobs.get(before.key)!).includes(Buffer.from([0x12, 0x56]))).toBe(true);
    expect(expectOk(await env.media.get(before.id))?.checksum).toBe(sha(Buffer.from(env.blobs.blobs.get(before.key)!)));
  });

  it("strips a PNG as well", async () => {
    const env = await setup();
    const item = await legacyUpload(env, "shot.png", "image/png", png());
    const outcome = expectOk(await env.media.stripStored());
    expect(outcome.ids).toEqual([item.id]);
    expect(containsGps(env.blobs.blobs.get(item.key)!)).toBe(false);
  });

  it("changes nothing when it runs again", async () => {
    const env = await setup();
    const a = await legacyUpload(env, "a.jpg", "image/jpeg", jpeg(6));
    const b = await legacyUpload(env, "b.png", "image/png", png());
    expectOk(await env.media.stripStored());
    const putsBefore = env.blobs.puts.length;
    const rowsBefore = JSON.stringify(expectOk(await env.db.findMany(COLLECTION, {}, { sort: { id: "asc" } })).items);

    const again = expectOk(await env.media.stripStored());

    expect(again.ids).toEqual([]);
    expect([...again.unchanged].sort()).toEqual([a.id, b.id].sort());
    expect(again.counts).toEqual({ scanned: 2, changed: 0, unchanged: 2, failed: 0 });
    expect(env.blobs.puts).toHaveLength(putsBefore);
    expect(JSON.stringify(expectOk(await env.db.findMany(COLLECTION, {}, { sort: { id: "asc" } })).items)).toBe(
      rowsBefore,
    );
  });

  it("leaves an item that was uploaded with stripping on untouched", async () => {
    const env = await setup();
    const item = expectOk(
      await env.media.upload({ filename: "new.jpg", contentType: "image/jpeg", data: jpeg() }),
    ).item;
    const outcome = expectOk(await env.media.stripStored());
    expect(outcome.unchanged).toEqual([item.id]);
    expect(outcome.ids).toEqual([]);
    expect(env.blobs.puts.filter((key) => key === item.key)).toHaveLength(1);
  });

  it("reports a file it cannot read to its end and goes on with the others", async () => {
    const env = await setup();
    const broken = await legacyUpload(env, "broken.jpg", "image/jpeg", jpeg().subarray(0, 12));
    const good = await legacyUpload(env, "good.jpg", "image/jpeg", jpeg());
    const brokenBytes = env.blobs.blobs.get(broken.key)!;

    const outcome = expectOk(await env.media.stripStored());

    expect(outcome.ids).toEqual([good.id]);
    expect(outcome.failed).toHaveLength(1);
    expect(outcome.failed[0]!.id).toBe(broken.id);
    expect(outcome.failed[0]!.message).toMatch(/could not be read to its end/);
    expect(outcome.failed[0]!.reason).toBe("unreadable");
    expect(outcome.counts).toEqual({ scanned: 2, changed: 1, unchanged: 0, failed: 1 });
    expect(env.blobs.blobs.get(broken.key)).toBe(brokenBytes);
    expect(containsGps(env.blobs.blobs.get(good.key)!)).toBe(false);
  });

  it("reports an item whose stored bytes are gone", async () => {
    const env = await setup();
    const lost = await legacyUpload(env, "lost.jpg", "image/jpeg", jpeg());
    env.blobs.blobs.delete(lost.key);
    const outcome = expectOk(await env.media.stripStored());
    expect(outcome.failed).toEqual([
      {
        id: lost.id,
        message: `media/default: the original of ${lost.id} is missing, so its metadata cannot be removed`,
        reason: "missing",
      },
    ]);
  });

  it("reports an item whose rewrite fails and still strips the others", async () => {
    const env = await setup();
    const a = await legacyUpload(env, "a.jpg", "image/jpeg", jpeg(1, 0x01));
    const b = await legacyUpload(env, "b.jpg", "image/jpeg", jpeg(1, 0x02));
    env.blobs.failPut = (key) => key === a.key;

    const outcome = expectOk(await env.media.stripStored());

    expect(outcome.ids).toEqual([b.id]);
    expect(outcome.failed).toEqual([
      { id: a.id, message: expect.stringContaining("cannot write") as unknown, reason: "unknown" },
    ]);
    expect(containsGps(env.blobs.blobs.get(a.key)!)).toBe(true);
    expect(expectOk(await env.media.get(a.id))!.checksum).toBe(sha(jpeg(1, 0x01)));

    env.blobs.failPut = () => false;
    const retry = expectOk(await env.media.stripStored());
    expect(retry.ids).toEqual([a.id]);
    expect(retry.unchanged).toEqual([b.id]);
  });

  it("names an item whose public copy could not be written and keeps it among the changed ones", async () => {
    const env = await setup();
    const item = await legacyUpload(env, "a.jpg", "image/jpeg", jpeg());
    env.blobs.failPut = (key) => key.startsWith("site/");

    const outcome = expectOk(await env.media.stripStored());

    expect(outcome.ids).toEqual([item.id]);
    expect(outcome.copyFailed).toEqual([
      { id: item.id, message: expect.stringContaining("cannot write") as unknown, reason: "copy-write" },
    ]);
    expect(containsGps(env.blobs.blobs.get(item.key)!)).toBe(false);

    env.blobs.failPut = () => false;
    expectOk(await env.media.syncPublic());
    expect(containsGps(env.blobs.blobs.get(copyKeyOf(item.id, item.filename))!)).toBe(false);
  });

  it("repairs the row of an item whose bytes were rewritten but whose row was not", async () => {
    const env = await setup();
    const source = jpeg();
    const item = await legacyUpload(env, "a.jpg", "image/jpeg", source);
    expectOk(await env.media.stripStored());
    expectOk(
      await env.db.updateMany(
        COLLECTION,
        { id: item.id },
        { checksum: sha(source), size: source.byteLength, sourceChecksum: null },
      ),
    );

    const outcome = expectOk(await env.media.stripStored());

    expect(outcome.ids).toEqual([item.id]);
    const row = expectOk(await env.media.get(item.id))!;
    expect(row.checksum).toBe(sha(env.blobs.blobs.get(item.key)!));
    expect(row.sourceChecksum).toBe(sha(source));
  });

  it("looks at ready JPEG, PNG, WebP and GIF items only", async () => {
    const env = await setup();
    const trashed = await legacyUpload(env, "trashed.jpg", "image/jpeg", jpeg(1, 0x03));
    const pdf = await legacyUpload(env, "doc.pdf", "application/pdf", bytes("%PDF-1.4 GPSLatitude"));
    const avif = await legacyUpload(
      env,
      "photo.avif",
      "image/avif",
      bytes([0, 0, 0, 0x18], "ftypavif", [0, 0, 0, 0], "avifmif1", "GPSLatitude"),
    );
    expectOk(await env.media.trash([trashed.id]));

    const outcome = expectOk(await env.media.stripStored());

    expect(outcome.counts).toEqual({ scanned: 0, changed: 0, unchanged: 0, failed: 0 });
    for (const item of [trashed, pdf, avif]) expect(containsGps(env.blobs.blobs.get(item.key)!)).toBe(true);
  });

  it("looks at 100 items without limit and names the next page", async () => {
    const env = await setup();
    for (let n = 0; n < 102; n += 1) await legacyUpload(env, `p${n}.jpg`, "image/jpeg", jpeg(1, (n % 200) + 1));
    const first = expectOk(await env.media.stripStored());
    expect(first.counts.scanned).toBe(100);
    expect(first.next).not.toBeNull();
    const rest = expectOk(await env.media.stripStored({ after: first.next! }));
    expect(rest.counts.scanned).toBe(2);
    expect(rest.next).toBeNull();
  });

  it("walks a large library in pages with limit and next", async () => {
    const env = await setup();
    const ids: string[] = [];
    for (let n = 0; n < 5; n += 1) ids.push((await legacyUpload(env, `p${n}.jpg`, "image/jpeg", jpeg(1, n + 1))).id);

    const first = expectOk(await env.media.stripStored({ limit: 2 }));
    expect(first.counts.scanned).toBe(2);
    expect(first.next).not.toBeNull();
    const second = expectOk(await env.media.stripStored({ limit: 2, after: first.next! }));
    expect(second.counts.scanned).toBe(2);
    const third = expectOk(await env.media.stripStored({ limit: 2, after: second.next! }));
    expect(third.counts.scanned).toBe(1);
    expect(third.next).toBeNull();
    expect([...first.ids, ...second.ids, ...third.ids].sort()).toEqual([...ids].sort());
  });

  it("refuses while stripImageMetadata is off", async () => {
    const env = await setup();
    const error = expectErr(await env.legacy.stripStored(), "CONFLICT");
    expect(error.message).toMatch(/stripImageMetadata is off/);
  });
});

describe("the media.stripStored step", () => {
  async function instance(overrides: Record<string, unknown> = {}) {
    const blobs = store();
    const db = createFakePersistence();
    const legacy = await createMediaDefault({ ...CONFIG, stripImageMetadata: false }, blobs, db, quiet, () => 10);
    const providers = new Map<string, unknown>([
      [BLOBSTORE.name, blobs],
      [PERSISTENCE.name, db],
    ]);
    const media = boundaryCast<Media>(
      await module.setup(configSchema.parse({ allowedTypes: ["*"], publicCopy: { prefix: "site/" }, ...overrides }), {
        get: <T>(contract: { name: string }): T => boundaryCast<T>(providers.get(contract.name), "host"),
        find: () => undefined,
        logger: silentLogger,
        root: process.cwd(),
        eventTriggers: [],
      }),
      "host",
    );
    return { blobs, legacy, media };
  }

  const run = (media: Media, input: Parameters<typeof runPipeline>[1] = {}) =>
    runPipeline(definePipeline({ name: "test", steps: ["media.stripStored"] }), input, {
      modules: [{ module, instance: media }],
    });

  it("answers the ids it changed in result.ids, so a following events.emit step announces them", async () => {
    const { legacy, media } = await instance();
    const item = expectOk(await legacy.upload({ filename: "a.jpg", contentType: "image/jpeg", data: jpeg() })).item;
    const res = await run(media);
    expect(res.status).toBe(200);
    expect(res.result).toEqual({
      ids: [item.id],
      unchanged: [],
      failed: [],
      counts: { scanned: 1, changed: 1, unchanged: 0, failed: 0 },
      pending: 0,
      next: null,
    });
  });

  it("takes limit and after from the body and refuses others with 400", async () => {
    const { legacy, media } = await instance();
    for (const n of [1, 2, 3])
      expectOk(await legacy.upload({ filename: `p${n}.jpg`, contentType: "image/jpeg", data: jpeg(1, n) }));
    const first = await run(media, { body: { limit: 2 } });
    expect(first.status).toBe(200);
    const page = boundaryCast<{ next: string; counts: { scanned: number } }>(first.result, "json");
    expect(page.counts.scanned).toBe(2);
    const second = await run(media, { body: { limit: 2, after: page.next } });
    expect(boundaryCast<{ counts: { scanned: number }; next: null }>(second.result, "json")).toMatchObject({
      counts: { scanned: 1 },
      next: null,
    });
    for (const limit of [0, -1, 1.5, 501, "ten"])
      expect((await run(media, { body: { limit } })).status, String(limit)).toBe(400);
    expect((await run(media, { body: { after: 5 } })).status).toBe(400);
  });

  it("answers 409 while stripImageMetadata is off", async () => {
    const { media } = await instance({ stripImageMetadata: false });
    const res = await run(media);
    expect(res.status).toBe(409);
  });

  it("describes its input and output", () => {
    const description = module.describe!(
      boundaryCast<Media>({ listLimits: () => ({ max: 200, fallback: 200 }), publicCopyEnabled: () => false }, "host"),
    ).stripStored;
    expect(description?.reads).toEqual([]);
    expect(description?.writes).toEqual(["result"]);
    expect(
      Object.keys(boundaryCast<{ properties: Record<string, unknown> }>(description?.input, "host").properties),
    ).toEqual(["limit", "after"]);
    expect(description?.output).toMatchObject({
      required: ["ids", "unchanged", "failed", "counts", "pending", "next"],
    });
  });
});
