import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, DONE, type Context } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createMediaDefault, type Config, type Media, type MediaItem } from "./impl.ts";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";
import module from "./module.ts";

const enc = new TextEncoder();
const bytes = (...parts: Array<number[] | string>): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === "string" ? [...enc.encode(p)] : p)));
const u32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const pngChunk = (type: string, data: number[]): number[] => [...u32(data.length), ...bytes(type), ...data, 0, 0, 0, 0];
const png = (width: number, height: number, fill = 1): Uint8Array =>
  bytes(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    pngChunk("IHDR", [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    pngChunk("IDAT", [fill, 2, 3, 4]),
    pngChunk("IEND", []),
  );
const pdf = (text: string): Uint8Array => bytes(`%PDF-1.4\n${text}\n%%EOF`);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

interface FakeBlobstore extends Blobstore {
  blobs: Map<string, { data: Uint8Array; contentType: string }>;
  failPut: (key: string) => boolean;
}

function fakeBlobstore(): FakeBlobstore {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  const store: FakeBlobstore = {
    blobs,
    failPut: () => false,
    async put(key: string, data: Uint8Array, options?: { contentType?: string }) {
      if (store.failPut(key)) return err(failure("TRANSIENT", `put ${key} failed`));
      blobs.set(key, { data, contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(key: string) {
      return ok(blobs.get(key)?.data ?? null);
    },
    async remove(key: string) {
      blobs.delete(key);
      return ok();
    },
    async move(from: string, to: string) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix: string) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.data.byteLength })));
    },
  };
  return store;
}

const config = (overrides: Partial<Config> = {}): Config => ({
  allowedTypes: ["image/*", "application/pdf"],
  deniedTypes: [],
  maxBytes: 4096,
  locales: ["de"],
  defaultLocale: "de",
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  replaceOriginals: true,
  ...overrides,
});

async function make(overrides: Partial<Config> = {}, clock?: () => number) {
  const blobs = fakeBlobstore();
  const db = createFakePersistence();
  const media: Media = await createMediaDefault(config(overrides), blobs, db, silentLogger, clock);
  return { media, blobs, db, steps: module.steps!(media) };
}

function ctxOf(
  files: Context["files"],
  params: Record<string, string> = {},
  payload: Record<string, unknown> = {},
): Context {
  return createContext({ trigger: { kind: "http", name: "t" }, payload, params, files });
}
const upload = (filename: string, contentType: string, data: Uint8Array) => ({ filename, contentType, data });
const sent = (filename: string, contentType: string, data: Uint8Array): Context["files"][number] => ({
  field: "file",
  filename,
  contentType,
  data,
});

describe("media/default replace", () => {
  it("keeps the id, key, path, name, folder and texts and records the new bytes", async () => {
    let at = 1000;
    const { media, blobs } = await make({}, () => (at += 10));
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")), "docs")).item;
    expectOk(await media.update(first.id, { alt: "The statute", title: "Statute" }, "de"));
    const next = pdf("two, a little longer");
    const replaced = expectOk(await media.replace(first.id, upload("statute-2024.pdf", "application/pdf", next)));
    expect(replaced?.replaced).toBe(true);
    const item = replaced!.item;
    expect({
      id: item.id,
      key: item.key,
      filename: item.filename,
      folder: item.folder,
      alt: item.alt,
      title: item.title,
    }).toEqual({
      id: first.id,
      key: first.key,
      filename: first.filename,
      folder: "docs",
      alt: "The statute",
      title: "Statute",
    });
    expect(item.checksum).toBe(sha(next));
    expect(item.size).toBe(next.byteLength);
    expect(item.updatedAt).toBeGreaterThan(first.updatedAt);
    expect(blobs.blobs.get(first.key)?.data).toEqual(next);
    expect(media.toPublicItem(item).path).toBe(media.toPublicItem(first).path);
    const read = expectOk(await media.read(first.id));
    expect(read?.data).toEqual(next);
    expect(read?.item.checksum).toBe(sha(next));
  });

  it("records the dimensions of a replacement image", async () => {
    const { media } = await make();
    const first = expectOk(await media.upload(upload("pic.png", "image/png", png(16, 8)))).item;
    expect([first.width, first.height]).toEqual([16, 8]);
    const replaced = expectOk(await media.replace(first.id, upload("other.png", "image/png", png(32, 4, 9))));
    expect([replaced!.item.width, replaced!.item.height]).toEqual([32, 4]);
    expect(expectOk(await media.get(first.id))?.width).toBe(32);
  });

  it("writes the public copy again", async () => {
    const { media, blobs } = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const copyKey = `site/media/${first.id}/statute.pdf`;
    expect(blobs.blobs.get(copyKey)?.data).toEqual(pdf("one"));
    expectOk(await media.replace(first.id, upload("x.pdf", "application/pdf", pdf("two"))));
    expect(blobs.blobs.get(copyKey)?.data).toEqual(pdf("two"));
    expect(blobs.blobs.get(copyKey)?.contentType).toBe("application/pdf");
  });

  it("changes nothing for the bytes the item already holds", async () => {
    const { media, blobs } = await make();
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    let writes = 0;
    blobs.failPut = () => {
      writes += 1;
      return false;
    };
    const again = expectOk(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("one"))));
    expect(again?.replaced).toBe(false);
    expect(again?.item.updatedAt).toBe(first.updatedAt);
    expect(writes).toBe(0);
  });

  it("refuses a file that is published as another type and leaves the stored one", async () => {
    const { media, blobs } = await make();
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const error = expectErr(
      await media.replace(first.id, upload("statute.png", "image/png", png(16, 8))),
      "UNSUPPORTED",
    );
    expect(error.status).toBe(415);
    expect(error.details).toEqual({ reason: "type-mismatch", expected: "application/pdf" });
    expect(blobs.blobs.get(first.key)?.data).toEqual(pdf("one"));
    expect(expectOk(await media.get(first.id))?.checksum).toBe(sha(pdf("one")));
  });

  it("holds a replacement to the type, size and pixel limits of an upload", async () => {
    const { media } = await make({ maxPixels: 100, maxBytes: 64, deniedTypes: ["image/gif"] });
    const first = expectOk(await media.upload(upload("pic.png", "image/png", png(8, 8)))).item;
    expect(
      expectErr(await media.replace(first.id, upload("big.png", "image/png", png(16, 16))), "VALIDATION").details,
    ).toMatchObject({ reason: "too-many-pixels", maxPixels: 100 });
    expectErr(await media.replace(first.id, upload("long.png", "image/png", new Uint8Array(65))), "PAYLOAD_TOO_LARGE");
    expectErr(
      await media.replace(first.id, upload("pic.gif", "image/gif", bytes("GIF89a", [1, 0, 1, 0, 0, 0, 0, 0x3b]))),
      "UNSUPPORTED",
    );
  });

  it("is refused with CONFLICT unless replaceOriginals is set", async () => {
    const { media, blobs } = await make({ replaceOriginals: false });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const error = expectErr(
      await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))),
      "CONFLICT",
    );
    expect(error.details).toEqual({ reason: "replace-disabled" });
    expect(blobs.blobs.get(first.key)?.data).toEqual(pdf("one"));
  });

  it("answers null for an item that is unknown or in the trash", async () => {
    const { media } = await make();
    expect(
      expectOk(
        await media.replace("00000000-0000-4000-8000-000000000000", upload("a.pdf", "application/pdf", pdf("one"))),
      ),
    ).toBeNull();
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    expectOk(await media.trash([first.id]));
    expect(expectOk(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))))).toBeNull();
  });

  it("leaves the stored row untouched when writing the bytes fails, so the same file can be sent again", async () => {
    const { media, blobs } = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    blobs.failPut = (key) => key.startsWith("site/");
    expectErr(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))), "TRANSIENT");
    expect(expectOk(await media.get(first.id))?.checksum).toBe(sha(pdf("one")));
    expect(blobs.blobs.get(`media/${first.id}/statute.pdf`)?.data).toEqual(pdf("one"));
    expect(blobs.blobs.get(`site/media/${first.id}/statute.pdf`)?.data).toEqual(pdf("one"));
    blobs.failPut = () => false;
    expect(
      expectOk(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))))?.replaced,
    ).toBe(true);
    expect(blobs.blobs.get(`site/media/${first.id}/statute.pdf`)?.data).toEqual(pdf("two"));
  });
});

describe("media/default replace failure paths", () => {
  const claimOf = async (db: Awaited<ReturnType<typeof make>>["db"], id: string) => {
    const row = expectOk(await db.findOne<MediaItem>("media_items", { id }));
    return { replaceClaim: row?.replaceClaim ?? null, replaceUntil: row?.replaceUntil ?? null };
  };
  const stored = (blobs: FakeBlobstore, id: string) => ({
    original: blobs.blobs.get(`media/${id}/statute.pdf`),
    copy: blobs.blobs.get(`site/media/${id}/statute.pdf`),
  });

  it("puts the earlier bytes back when the row no longer matches after the bytes are written", async () => {
    const { media, blobs, db } = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const updateMany = db.updateMany.bind(db);
    let calls = 0;
    db.updateMany = async (...args: Parameters<typeof updateMany>) => {
      calls += 1;
      return calls === 2 ? ok(0) : updateMany(...args);
    };
    expectErr(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))), "CONFLICT");
    const { original, copy } = stored(blobs, first.id);
    expect(original?.data).toEqual(pdf("one"));
    expect(copy?.data).toEqual(pdf("one"));
    expect(original?.contentType).toBe("application/pdf");
    expect(expectOk(await media.get(first.id))?.checksum).toBe(sha(pdf("one")));
  });

  it("puts the original back when the public copy cannot be written", async () => {
    const { media, blobs } = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    blobs.failPut = (key) => key.startsWith("site/");
    expectErr(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))), "TRANSIENT");
    expect(stored(blobs, first.id).original?.data).toEqual(pdf("one"));
  });

  it("refuses a second replacement of the same item while one holds the claim, and lets the first finish", async () => {
    const { media, blobs, db } = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const updateMany = db.updateMany.bind(db);
    let racing = true;
    db.updateMany = async (...args: Parameters<typeof updateMany>) => {
      const result = await updateMany(...args);
      if (racing) {
        racing = false;
        expectErr(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("three"))), "CONFLICT");
      }
      return result;
    };
    expect(
      expectOk(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))))?.replaced,
    ).toBe(true);
    expect(stored(blobs, first.id).original?.data).toEqual(pdf("two"));
    expect(await claimOf(db, first.id)).toEqual({ replaceClaim: null, replaceUntil: null });
  });

  it("refuses a second instance over the same database that reads the row after the first has claimed it", async () => {
    const shared = await make({ publicCopy: { prefix: "site/" } });
    const other: Media = await createMediaDefault(
      config({ publicCopy: { prefix: "site/" } }),
      shared.blobs,
      shared.db,
      silentLogger,
    );
    const first = expectOk(await shared.media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const updateMany = shared.db.updateMany.bind(shared.db);
    let racing = true;
    shared.db.updateMany = async (...args: Parameters<typeof updateMany>) => {
      const result = await updateMany(...args);
      if (racing) {
        racing = false;
        expectErr(await other.replace(first.id, upload("statute.pdf", "application/pdf", pdf("other"))), "CONFLICT");
        expect(stored(shared.blobs, first.id).original?.data).toEqual(pdf("one"));
      }
      return result;
    };
    expect(
      expectOk(await shared.media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))))?.replaced,
    ).toBe(true);
    expect(stored(shared.blobs, first.id).original?.data).toEqual(pdf("two"));
    expect(stored(shared.blobs, first.id).copy?.data).toEqual(pdf("two"));
    expect(expectOk(await shared.media.get(first.id))?.checksum).toBe(sha(pdf("two")));
  });

  it("refuses a second instance that read the row before the first claimed it and claims while the first holds the claim", async () => {
    const shared = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await shared.media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const delayed: typeof shared.db = { ...shared.db };
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const updateMany = shared.db.updateMany.bind(shared.db);
    let gated = false;
    delayed.updateMany = async (...args: Parameters<typeof updateMany>) => {
      if (gated) await gate;
      return updateMany(...args);
    };
    const lagging: Media = await createMediaDefault(
      config({ publicCopy: { prefix: "site/" } }),
      shared.blobs,
      delayed,
      silentLogger,
    );
    gated = true;
    const late = lagging.replace(first.id, upload("statute.pdf", "application/pdf", pdf("late")));
    await new Promise((resolve) => setTimeout(resolve, 20));
    let racing = true;
    shared.db.updateMany = async (...args: Parameters<typeof updateMany>) => {
      const result = await updateMany(...args);
      if (racing) {
        racing = false;
        release();
        expectErr(await late, "CONFLICT");
        expect(stored(shared.blobs, first.id).original?.data).toEqual(pdf("one"));
      }
      return result;
    };
    expect(
      expectOk(await shared.media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))))?.replaced,
    ).toBe(true);
    expect(stored(shared.blobs, first.id).original?.data).toEqual(pdf("two"));
    expect(expectOk(await shared.media.get(first.id))?.checksum).toBe(sha(pdf("two")));
  });

  it("takes over a claim that has lapsed and refuses one that is still held", async () => {
    let at = 10_000;
    const { media, blobs, db } = await make({ publicCopy: { prefix: "site/" }, uploadStaleAfterMs: 1000 }, () => at);
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    expectOk(await db.updateMany("media_items", { id: first.id }, { replaceClaim: "gone", replaceUntil: at + 500 }));
    expectErr(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))), "CONFLICT");
    expect(stored(blobs, first.id).original?.data).toEqual(pdf("one"));
    at += 501;
    expect(
      expectOk(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))))?.replaced,
    ).toBe(true);
    expect(await claimOf(db, first.id)).toEqual({ replaceClaim: null, replaceUntil: null });
  });

  it("stops before it writes the public copy when another instance took over the claim after the original was written", async () => {
    let at = 10_000;
    const shared = await make({ publicCopy: { prefix: "site/" }, uploadStaleAfterMs: 1000 }, () => at);
    const other: Media = await createMediaDefault(
      config({ publicCopy: { prefix: "site/" }, uploadStaleAfterMs: 1000 }),
      shared.blobs,
      shared.db,
      silentLogger,
      () => at,
    );
    const first = expectOk(await shared.media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const put = shared.blobs.put.bind(shared.blobs);
    let stalled = true;
    shared.blobs.put = async (key, data, options) => {
      const result = await put(key, data, options);
      if (stalled && !key.startsWith("site/")) {
        stalled = false;
        at += 2000;
        expect(
          expectOk(await other.replace(first.id, upload("statute.pdf", "application/pdf", pdf("other"))))?.replaced,
        ).toBe(true);
      }
      return result;
    };
    expectErr(await shared.media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))), "CONFLICT");
    expect(stored(shared.blobs, first.id).copy?.data).toEqual(pdf("other"));
    expect(expectOk(await shared.media.get(first.id))?.checksum).toBe(sha(pdf("other")));
  });

  it("leaves the public copy of an item alone while a replacement holds it", async () => {
    const { media, blobs, db } = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    expectOk(
      await db.updateMany(
        "media_items",
        { id: first.id },
        { replaceClaim: "someone", replaceUntil: Date.now() + 60_000 },
      ),
    );
    blobs.blobs.delete(`site/media/${first.id}/statute.pdf`);

    expect(expectOk(await media.syncPublic())).toEqual({ written: 0, removed: 0, missing: 0 });
    expect(stored(blobs, first.id).copy).toBeUndefined();

    expectOk(await db.updateMany("media_items", { id: first.id }, { replaceClaim: null, replaceUntil: null }));
    expect(expectOk(await media.syncPublic())).toEqual({ written: 1, removed: 0, missing: 0 });
    expect(stored(blobs, first.id).copy?.data).toEqual(pdf("one"));
  });

  it("does not put its earlier bytes back over a replacement another instance made after this claim lapsed", async () => {
    let at = 10_000;
    const shared = await make({ publicCopy: { prefix: "site/" }, uploadStaleAfterMs: 1000 }, () => at);
    const other: Media = await createMediaDefault(
      config({ publicCopy: { prefix: "site/" }, uploadStaleAfterMs: 1000 }),
      shared.blobs,
      shared.db,
      silentLogger,
      () => at,
    );
    const first = expectOk(await shared.media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const put = shared.blobs.put.bind(shared.blobs);
    let stalled = true;
    shared.blobs.put = async (key, data, options) => {
      const result = await put(key, data, options);
      if (stalled && key.startsWith("site/")) {
        stalled = false;
        at += 2000;
        expect(
          expectOk(await other.replace(first.id, upload("statute.pdf", "application/pdf", pdf("other"))))?.replaced,
        ).toBe(true);
        return err(failure("TRANSIENT", "put failed"));
      }
      return result;
    };
    expectErr(await shared.media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))), "TRANSIENT");
    expect(stored(shared.blobs, first.id).original?.data).toEqual(pdf("other"));
    expect(expectOk(await shared.media.get(first.id))?.checksum).toBe(sha(pdf("other")));
  });
});

describe("media/default replace step", () => {
  it("answers the public item and lets the run go on, also for the bytes already stored", async () => {
    const { media, steps } = await make();
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const changed = expectOk(
      await steps.replace(ctxOf([sent("s.pdf", "application/pdf", pdf("two"))], { id: first.id })),
    );
    const item = boundaryCast<Record<string, unknown>>(changed.result, "host");
    expect(item).toMatchObject({ id: first.id, path: `/media/${first.id}/statute.pdf`, size: pdf("two").byteLength });
    expect(Reflect.get(changed, DONE)).toBeUndefined();
    const same = expectOk(await steps.replace(ctxOf([sent("s.pdf", "application/pdf", pdf("two"))], { id: first.id })));
    expect(Reflect.get(same, DONE)).toBeUndefined();
    expect(same.result).toEqual(changed.result);
  });

  it("replace: leaves another item's bytes and row untouched", async () => {
    const { media, steps, blobs } = await make();
    const target = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const other = expectOk(await media.upload(upload("minutes.pdf", "application/pdf", pdf("minutes")))).item;
    expectOk(await steps.replace(ctxOf([sent("s.pdf", "application/pdf", pdf("two"))], { id: target.id })));
    expect(blobs.blobs.get(other.key)?.data).toEqual(pdf("minutes"));
    expect(expectOk(await media.get(other.id))).toMatchObject({
      checksum: sha(pdf("minutes")),
      updatedAt: other.updatedAt,
    });
    provesObjectBinding("media/default", "replace");
  });

  it("maps the refusals to their status codes", async () => {
    const { media, steps } = await make();
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    expect(expectErr(await steps.replace(ctxOf([], { id: first.id })), "VALIDATION").status).toBe(400);
    expect(
      expectErr(
        await steps.replace(
          ctxOf([sent("a.pdf", "application/pdf", pdf("a")), sent("b.pdf", "application/pdf", pdf("b"))], {
            id: first.id,
          }),
        ),
        "VALIDATION",
      ).status,
    ).toBe(400);
    expect(
      expectErr(
        await steps.replace(ctxOf([sent("a.pdf", "application/pdf", pdf("a"))], { id: "missing" })),
        "NOT_FOUND",
      ).status,
    ).toBe(404);
    expect(
      expectErr(await steps.replace(ctxOf([sent("a.png", "image/png", png(16, 8))], { id: first.id })), "UNSUPPORTED")
        .status,
    ).toBe(415);
  });
});

describe("media/default serve with replaceable originals", () => {
  const served = async (steps: ReturnType<NonNullable<typeof module.steps>>, id: string, name: string) =>
    boundaryCast<{ headers?: Record<string, string> }>(
      expectOk(await steps.serve(ctxOf([], { id, name }))).result,
      "host",
    ).headers;

  it("revalidates an original with an ETag that follows the stored bytes", async () => {
    const { media, steps } = await make();
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    expect(await served(steps, first.id, "statute.pdf")).toMatchObject({
      "cache-control": "private, no-cache",
      etag: `"${sha(pdf("one"))}"`,
    });
    expectOk(await media.replace(first.id, upload("statute.pdf", "application/pdf", pdf("two"))));
    expect(await served(steps, first.id, "statute.pdf")).toMatchObject({ etag: `"${sha(pdf("two"))}"` });
  });

  it("is public with a public copy", async () => {
    const { media, steps } = await make({ publicCopy: { prefix: "site/" } });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    expect((await served(steps, first.id, "statute.pdf"))?.["cache-control"]).toBe("public, no-cache");
  });

  it("stays immutable without the option", async () => {
    const { media, steps } = await make({ replaceOriginals: false });
    const first = expectOk(await media.upload(upload("statute.pdf", "application/pdf", pdf("one")))).item;
    const headers = await served(steps, first.id, "statute.pdf");
    expect(headers?.["cache-control"]).toBe("private, max-age=31536000, immutable");
    expect(headers).not.toHaveProperty("etag");
  });
});
