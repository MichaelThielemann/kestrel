import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { COLLECTION, createMediaDefault, type Config, type Media, type MediaItem } from "./impl.ts";
import module from "./module.ts";

type Line = { message: string; fields: unknown };

interface World {
  media: Media;
  blobs: Blobstore & { blobs: Map<string, Uint8Array> };
  db: FakePersistence;
  errors: Line[];
  warnings: Line[];
}

const CONFIG: Config = {
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 4096,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 60_000,
  anonymousList: "ids",
  publicCopy: { prefix: "site/" },
  replaceOriginals: true,
};
const ORIGINAL_HINT = "put the file back under this key from a copy of the blob store";
const PUBLIC_COPY_HINT = `${ORIGINAL_HINT}, then run media.syncPublic`;

function store(): World["blobs"] {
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
    async move(from) {
      return err(failure("NOT_FOUND", from));
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
}

async function world(overrides: Partial<Config> = {}, clock: () => number = () => 1000): Promise<World> {
  const blobs = store();
  const db = createFakePersistence();
  const errors: Line[] = [];
  const warnings: Line[] = [];
  const logger: Logger = {
    step() {},
    info() {},
    warn: (message, fields) => {
      warnings.push({ message, fields });
    },
    error: (message, fields) => {
      errors.push({ message, fields });
    },
  };
  return {
    media: await createMediaDefault({ ...CONFIG, ...overrides }, blobs, db, logger, clock),
    blobs,
    db,
    errors,
    warnings,
  };
}

const enc = new TextEncoder();
const brokenJpeg = () => Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0x7f, 0xff, ...enc.encode("Exif\0\0GPSLatitude")]);
const avif = () => Uint8Array.from([0, 0, 0, 24, ...enc.encode("ftypavif"), 0, 0, 0, 0, ...enc.encode("avifmif1")]);
const png = (width: number, height: number) =>
  Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0,
    0,
    0,
    13,
    ...enc.encode("IHDR"),
    0,
    0,
    0,
    width,
    0,
    0,
    0,
    height,
    8,
    2,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...enc.encode("IEND"),
    0,
    0,
    0,
    0,
  ]);
const text = (body: string) => ({ filename: "note.txt", contentType: "text/plain", data: enc.encode(body) });

async function stored(w: World, file = text("one")): Promise<MediaItem> {
  return expectOk(await w.media.upload(file)).item;
}

describe("media/default: an original the blob store has lost", () => {
  it("is named with its key, the effect and the way back in every log line about it", async () => {
    const w = await world();
    const item = await stored(w);
    w.blobs.blobs.clear();
    expect(expectOk(await w.media.load(item.id))).toBeNull();
    expect(expectOk(await w.media.syncPublic()).missing).toBe(1);
    expectOk(await w.media.trash([item.id]));
    expectOk(await w.media.restore([item.id]));
    const fields = { id: item.id, key: item.key };
    expect(w.errors).toEqual([
      {
        message: `media/default: the original of ${item.id} is missing at ${item.key}, so its bytes could not be loaded`,
        fields: { ...fields, hint: ORIGINAL_HINT },
      },
      {
        message: `media/default: the original of ${item.id} is missing at ${item.key}, so its public copy was not written`,
        fields: { ...fields, hint: PUBLIC_COPY_HINT },
      },
      {
        message: `media/default: the original of ${item.id} is missing at ${item.key}, so its public copy was not written`,
        fields: { ...fields, hint: PUBLIC_COPY_HINT },
      },
    ]);
  });

  it("fails a read with the hint for the log line beside the text", async () => {
    const w = await world();
    const item = await stored(w);
    w.blobs.blobs.clear();
    await expect(w.media.read(item.id)).rejects.toMatchObject({
      message: `media/default: the original of ${item.id} is missing at ${item.key}, so its bytes could not be loaded`,
      hint: ORIGINAL_HINT,
    });
  });

  it("is reported by media.stripStored without its key, which the log line has", async () => {
    const w = await world();
    const sent = await stored(await world({ stripImageMetadata: false }), {
      filename: "a.png",
      contentType: "image/png",
      data: png(2, 2),
    });
    expectOk(await w.db.createOne(COLLECTION, { ...sent }));
    const outcome = expectOk(await w.media.stripStored());
    expect(outcome.failed).toEqual([
      {
        id: sent.id,
        message: `media/default: the original of ${sent.id} is missing, so its metadata cannot be removed`,
        reason: "missing",
      },
    ]);
    expect(w.warnings).toMatchObject([
      {
        fields: {
          id: sent.id,
          reason: "missing",
          hint: "put the file back from a copy of the blob store; media.reconcile lists its key under rowsWithoutBlob",
        },
      },
    ]);
  });
});

describe("media/default: what a stored upload lacks", () => {
  it("warns with the id of the item when a file that cannot be read to its end is stored as sent, and only then", async () => {
    const w = await world({ unstrippableImages: "store" });
    const item = await stored(w, { filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() });
    expect(w.warnings).toEqual([
      {
        message:
          "media/default: broken.jpg could not be read to its end, so it is stored as sent, with any metadata it holds, such as the place it was taken",
        fields: {
          id: item.id,
          name: "broken.jpg",
          hint: 'save or export it again as JPEG, PNG, WebP or GIF and upload that; with unstrippableImages "reject" such a file is refused',
        },
      },
    ]);

    const strict = await world();
    expectErr(
      await strict.media.upload({ filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() }),
      "UNSUPPORTED",
    );
    expect(strict.warnings).toEqual([]);
  });

  it("names the way to an image for an SVG that no step sanitized", async () => {
    const w = await world();
    const item = await stored(w, {
      filename: "logo.svg",
      contentType: "image/svg+xml",
      data: enc.encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    });
    expect(w.warnings).toEqual([
      {
        message: `media/default: SVG ${item.id} did not pass sanitize.svg before it was stored, so its public copy is written as application/octet-stream`,
        fields: { id: item.id, hint: "run sanitize.svg before the upload step, then upload the file as a new item" },
      },
    ]);
  });
});

describe("media/default: a refusal says what happened and why, and leaves the fix to the log line", () => {
  it.each([
    [
      "an AVIF image",
      { filename: "holiday.avif", contentType: "image/avif", data: avif() },
      "UNSUPPORTED",
      "media/default: holiday.avif is an AVIF image and its metadata, such as the place it was taken, cannot be removed, so it was not stored",
      'convert it to JPEG or PNG and upload that, or set unstrippableImages to "store" to store such files as they are sent',
    ],
    [
      "a broken JPEG",
      { filename: "broken.jpg", contentType: "image/jpeg", data: brokenJpeg() },
      "UNSUPPORTED",
      "media/default: broken.jpg could not be read to its end, so its metadata, such as the place it was taken, cannot be removed and it was not stored",
      'save or export it again as JPEG, PNG, WebP or GIF and upload that, or set unstrippableImages to "store" to store such files as they are sent',
    ],
    [
      "a picture with too many pixels",
      { filename: "wide.png", contentType: "image/png", data: png(20, 10) },
      "VALIDATION",
      "media/default: wide.png has 20 x 10 pixels, more than the 100 allowed, so it was not stored",
      "scale the picture down, or raise maxPixels",
    ],
  ] as const)("%s", async (_what, file, code, message, hint) => {
    const w = await world({ maxPixels: 100 });
    expect(expectErr(await w.media.upload(file), code)).toMatchObject({ message, hint });
  });

  it("replacing while it is off, with another type and with too many pixels", async () => {
    const off = await world({ replaceOriginals: false });
    const kept = await stored(off);
    expect(expectErr(await off.media.replace(kept.id, text("two")), "CONFLICT")).toMatchObject({
      message: "media/default: replacing the file of an item is switched off, so nothing was replaced",
      hint: "set replaceOriginals to true to allow it; a replacement overwrites the stored original for good",
      details: { reason: "replace-disabled" },
    });

    const w = await world({ maxPixels: 100 });
    const note = await stored(w);
    expect(
      expectErr(
        await w.media.replace(note.id, { filename: "a.png", contentType: "image/png", data: png(2, 2) }),
        "UNSUPPORTED",
      ),
    ).toMatchObject({
      message:
        "media/default: the new file would not be published as text/plain like note.txt, so nothing was replaced",
      hint: "upload it as a new item",
      details: { reason: "type-mismatch", expected: "text/plain" },
    });
    const picture = await stored(w, { filename: "a.png", contentType: "image/png", data: png(2, 2) });
    expect(
      expectErr(
        await w.media.replace(picture.id, { filename: "a.png", contentType: "image/png", data: png(20, 10) }),
        "VALIDATION",
      ),
    ).toMatchObject({
      message: "media/default: the new file has 20 x 10 pixels, more than the 100 allowed, so nothing was replaced",
      hint: "scale the picture down, or raise maxPixels",
    });
  });

  it("removing stored metadata while the setting is off", async () => {
    const w = await world({ stripImageMetadata: false });
    expect(expectErr(await w.media.stripStored(), "CONFLICT")).toMatchObject({
      message: "media/default: stripImageMetadata is off, so media.stripStored has nothing to apply",
      hint: "set stripImageMetadata to true first",
      details: { reason: "strip-disabled" },
    });
  });

  it("an upload that outlived its time", async () => {
    let clock = 0;
    const w = await world({}, () => clock);
    const put = w.blobs.put.bind(w.blobs);
    w.blobs.put = async (key, data, options) => {
      const done = await put(key, data, options);
      if (key.startsWith("site/")) {
        clock = 61_000;
        w.blobs.put = put;
        expectOk(await w.media.syncPublic());
      }
      return done;
    };
    expect(expectErr(await w.media.upload(text("one")), "TRANSIENT")).toMatchObject({
      message:
        "media/default: storing note.txt took longer than 60000 ms, so the upload was given up and the file is not in the library",
      hint: "find out why the blob store is slow, or raise uploadStaleAfterMs",
    });
  });
});

describe("media/default: an item another call changed meanwhile", () => {
  it("refuses a replacement with the reason stale when the item changed before it was recorded", async () => {
    const w = await world({ publicCopy: undefined });
    const item = await stored(w);
    const put = w.blobs.put.bind(w.blobs);
    w.blobs.put = async (key, data, options) => {
      expectOk(await w.db.updateMany(COLLECTION, { id: item.id }, { updatedAt: 5000 }));
      return put(key, data, options);
    };
    expect(expectErr(await w.media.replace(item.id, text("two")), "CONFLICT")).toMatchObject({
      message: `media/default: ${item.id} changed while its file was replaced, so the replacement was not recorded`,
      details: { reason: "stale" },
    });
  });

  it("names the attempts when a restore or a move to the trash loses against other calls", async () => {
    const w = await world();
    const item = await stored(w);
    const updateMany = w.db.updateMany.bind(w.db);
    w.db.updateMany = async (collection, filter, patch) =>
      "trashVersion" in patch ? ok(0) : updateMany(collection, filter, patch);
    expect(expectErr(await w.media.trash([item.id]), "TRANSIENT").message).toBe(
      `media/default: ${item.id} was not moved to the trash, because other calls changed it during each of 3 attempts`,
    );
    w.db.updateMany = updateMany;
    expectOk(await w.media.trash([item.id]));
    w.db.updateMany = async (collection, filter, patch) =>
      "trashVersion" in patch ? ok(0) : updateMany(collection, filter, patch);
    expect(expectErr(await w.media.restore([item.id]), "TRANSIENT").message).toBe(
      `media/default: ${item.id} was not restored, because other calls changed it during each of 3 attempts`,
    );
  });
});

describe("media.upload with several files", () => {
  const upload = (w: World, files: Array<{ filename: string; contentType: string; data: Uint8Array }>) =>
    runPipeline(
      definePipeline({ name: "uploadMedia", steps: ["media.upload"] }),
      { files: files.map((file) => ({ field: "file", ...file })), requestId: "req-1" },
      { modules: [{ module, instance: w.media }] },
    );

  it("logs each refused file with the cause and the fix, and answers it without the fix", async () => {
    const w = await world({ allowedTypes: ["text/plain", "image/*"], maxBytes: 64 });
    const refused = await upload(w, [
      text("one"),
      { filename: "photo.avif", contentType: "image/avif", data: avif() },
      text("x".repeat(65)),
    ]);
    expect(refused).toMatchObject({
      status: 200,
      result: {
        items: [{ filename: "note.txt" }],
        errors: [
          { filename: "photo.avif", status: 415, details: { reason: "metadata-format", format: "image/avif" } },
          { filename: "note.txt", status: 413 },
        ],
      },
    });
    expect(JSON.stringify(refused.result)).not.toContain("hint");
    const line = {
      message: "media/default: a file was left out of an upload of several",
      fields: expect.objectContaining({ runId: expect.any(String) as unknown, requestId: "req-1" }) as unknown,
    };
    expect(w.warnings).toEqual([line, line]);
    expect(w.warnings.map((warning) => warning.fields)).toMatchObject([
      {
        filename: "photo.avif",
        code: "UNSUPPORTED",
        reason: "metadata-format",
        error: expect.stringContaining("photo.avif") as unknown,
        hint: expect.stringContaining("unstrippableImages") as unknown,
      },
      { filename: "note.txt", code: "PAYLOAD_TOO_LARGE", error: "media/default: file exceeds 64 bytes" },
    ]);
  });
});

describe("media/default: the log line of a store failure", () => {
  it("carries code, reason, cause and hint when an upload cannot be marked as failed", async () => {
    const w = await world();
    w.blobs.put = async () => err(failure("TRANSIENT", "store down"));
    w.db.updateMany = async () =>
      err(
        failure("TRANSIENT", "could not write", {
          details: { reason: "storage-full" },
          cause: new Error("SQLITE_FULL"),
          hint: "free space",
        }),
      );
    expectErr(await w.media.upload(text("one")), "TRANSIENT");
    expect(w.errors).toMatchObject([
      {
        fields: {
          error: "could not write",
          code: "TRANSIENT",
          reason: "storage-full",
          cause: "SQLITE_FULL",
          hint: "free space",
        },
      },
    ]);
  });
});
