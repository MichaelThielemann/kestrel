import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, DONE, type Context } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import module from "./module.ts";
import { createMediaDefault, type Config } from "./impl.ts";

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

function jpegWithGps(): Uint8Array {
  const exif = bytes(
    "Exif\0\0MM\0*",
    [0, 0, 0, 8, 0, 1, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 0x1a, 0, 0, 0, 0],
    "GPSLatitude-52.5200N",
  );
  return bytes(
    [0xff, 0xd8],
    segment(0xe1, exif),
    segment(0xc0, bytes([8, 0, 48, 0, 64, 1, 1, 0x11, 0])),
    segment(0xda, bytes([1, 1, 0, 0, 63, 0])),
    [0x12, 0x34],
    [0xff, 0xd9],
  );
}

const PNG = bytes([0x89], "PNG\r\n\x1a\n", [0, 0, 0, 13], "IHDR", [0, 0, 0, 2, 0, 0, 0, 3, 8, 6, 0, 0, 0, 0, 0, 0, 0]);
const OTHER_PNG = bytes(
  [0x89],
  "PNG\r\n\x1a\n",
  [0, 0, 0, 13],
  "IHDR",
  [0, 0, 0, 4, 0, 0, 0, 5, 8, 6, 0, 0, 0, 0, 0, 0, 0],
);

function fakeBlobstore(): Blobstore & { puts: number; blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  const store = {
    blobs,
    puts: 0,
    async put(key: string, data: Uint8Array) {
      store.puts++;
      blobs.set(key, data);
      return ok();
    },
    async get(key: string) {
      return ok(blobs.get(key) ?? null);
    },
    async remove(key: string) {
      blobs.delete(key);
      return ok();
    },
    async move(from: string, to: string) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", from));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list(prefix: string) {
      return ok([...blobs].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.byteLength })));
    },
  };
  return store;
}

const CONFIG: Config = {
  allowedTypes: ["image/*"],
  deniedTypes: [],
  maxBytes: 4096,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  unstrippableImages: "store",
  anonymousList: "ids",
};
const noLogger: Logger = { step() {}, info() {}, error() {}, warn() {} };

async function setup(overrides: Partial<Config> = {}) {
  const blobs = fakeBlobstore();
  const db = createFakePersistence();
  const media = await createMediaDefault({ ...CONFIG, ...overrides }, blobs, db, noLogger);
  return { media, blobs, db, steps: module.steps!(media) };
}

const png = (filename = "a.png", data: Uint8Array = PNG) => ({
  field: "file",
  filename,
  contentType: "image/png",
  data,
});
const ctxFor = (id: string, files: Context["files"], payload: Record<string, unknown> = {}): Context =>
  createContext({ trigger: { kind: "event", name: "t" }, payload, params: { id }, files });

describe("media.uploadWithId", () => {
  it("stores the item under params.id with the same projection as media.upload", async () => {
    const { steps } = await setup();
    const id = randomUUID();
    const item = boundaryCast<{ id: string; path: string }>(
      expectOk(await steps.uploadWithId(ctxFor(id, [png()], { folder: "docs" }))).result,
      "host",
    );
    expect(item.id).toBe(id);
    expect(item.path).toBe(`/media/${id}/a.png`);
    const plain = boundaryCast<Record<string, unknown>>(
      expectOk(
        await steps.upload(createContext({ trigger: { kind: "http", name: "t" }, payload: {}, files: [png("b.png")] })),
      ).result,
      "host",
    );
    expect(Object.keys(item).sort()).toEqual(Object.keys(plain).sort());
  });

  it("is idempotent for the same id, folder, name and bytes, and ends the pipeline", async () => {
    const { steps, blobs } = await setup();
    const id = randomUUID();
    expectOk(await steps.uploadWithId(ctxFor(id, [png()])));
    const puts = blobs.puts;
    const again = expectOk(await steps.uploadWithId(ctxFor(id, [png()])));
    expect(Reflect.get(again, DONE)).toBe(true);
    expect(blobs.puts).toBe(puts);
  });

  it("answers CONFLICT with the reason exists when the id holds other bytes or another name", async () => {
    const { steps } = await setup();
    const id = randomUUID();
    expectOk(await steps.uploadWithId(ctxFor(id, [png()])));
    expect(
      expectErr(await steps.uploadWithId(ctxFor(id, [png("a.png", OTHER_PNG)])), "CONFLICT").details,
    ).toMatchObject({ reason: "exists" });
    expect(expectErr(await steps.uploadWithId(ctxFor(id, [png("b.png")])), "CONFLICT").details).toMatchObject({
      reason: "exists",
    });
  });

  it("keeps a folder and name taken under another id a CONFLICT on location, even for the same bytes", async () => {
    const { steps } = await setup();
    expectOk(await steps.uploadWithId(ctxFor(randomUUID(), [png()])));
    const error = expectErr(await steps.uploadWithId(ctxFor(randomUUID(), [png()])), "CONFLICT");
    expect(error.details).toMatchObject({ field: "location" });
  });

  it("sniffs the type, enforces the size limit and strips image metadata like media.upload", async () => {
    const { steps, blobs } = await setup({ maxBytes: 200 });
    const html = {
      field: "file",
      filename: "x.png",
      contentType: "image/png",
      data: enc.encode("<html><script>alert(1)</script></html>"),
    };
    expect(expectErr(await steps.uploadWithId(ctxFor(randomUUID(), [html])), "UNSUPPORTED").status).toBe(415);
    expect(
      expectErr(
        await steps.uploadWithId(ctxFor(randomUUID(), [png("big.png", new Uint8Array(201).fill(0x89))])),
        "PAYLOAD_TOO_LARGE",
      ).status,
    ).toBe(413);
    expectOk(
      await steps.uploadWithId(
        ctxFor(randomUUID(), [
          { field: "file", filename: "photo.jpg", contentType: "image/jpeg", data: jpegWithGps() },
        ]),
      ),
    );
    expect([...blobs.blobs.values()].some((data) => Buffer.from(data).includes("GPSLatitude"))).toBe(false);
  });

  it("answers TRANSIENT, not a final conflict, while an upload under the id is still under way, and conflict once it is stale", async () => {
    let at = 1_000;
    const blobs = fakeBlobstore();
    const db = createFakePersistence();
    const media = await createMediaDefault(CONFIG, blobs, db, noLogger, () => at);
    const steps = module.steps!(media);
    const id = randomUUID();
    expectOk(
      await db.createOne("media_items", {
        id,
        filename: "other.png",
        folder: "",
        location: "other.png",
        contentType: "image/png",
        size: 1,
        key: `media/${id}/other.png`,
        checksum: "x",
        sourceChecksum: null,
        status: "uploading",
        createdAt: at,
        updatedAt: at,
      }),
    );
    const busy = expectErr(await steps.uploadWithId(ctxFor(id, [png()])), "TRANSIENT");
    expect(busy.status).toBe(503);
    expect(expectErr(await steps.planImport(ctxFor(id, [png()])), "TRANSIENT").status).toBe(503);
    at += CONFIG.uploadStaleAfterMs;
    expect(expectErr(await steps.uploadWithId(ctxFor(id, [png()])), "CONFLICT").details).toMatchObject({
      reason: "exists",
    });
  });

  it("takes exactly one file", async () => {
    const { steps } = await setup();
    expect(expectErr(await steps.uploadWithId(ctxFor(randomUUID(), [])), "VALIDATION").status).toBe(400);
    expect(expectErr(await steps.uploadWithId(ctxFor(randomUUID(), [png(), png("b.png")])), "VALIDATION").status).toBe(
      400,
    );
  });

  it.each([
    ["a path", "../media"],
    ["a slash", "a/b"],
    ["an encoded slash", "%2f"],
    ["a NUL", `${randomUUID().slice(0, 35)}\0`],
    ["an upper-case UUID", randomUUID().toUpperCase()],
    ["an over-long value", `${randomUUID()}${"0".repeat(4096)}`],
  ])("refuses %s as id with 400 in both steps and stores nothing", async (_label, id) => {
    const { steps, blobs, db } = await setup();
    expect(expectErr(await steps.uploadWithId(ctxFor(id, [png()])), "VALIDATION").status).toBe(400);
    expect(expectErr(await steps.planImport(ctxFor(id, [png()])), "VALIDATION").status).toBe(400);
    expect(blobs.puts).toBe(0);
    expect(expectOk(await db.findMany("media_items", {})).items).toEqual([]);
  });
});

describe("media.planImport", () => {
  const plan = async (
    steps: Awaited<ReturnType<typeof setup>>["steps"],
    id: string,
    file = png(),
    folder = "",
  ): Promise<ImportCheck | undefined> => expectOk(await steps.planImport(ctxFor(id, [file], { folder }))).importCheck;

  it("answers new, unchanged by id, same-file by location and conflicts, and writes nothing", async () => {
    const { steps, blobs, db } = await setup();
    const id = randomUUID();
    expect(await plan(steps, id)).toEqual({ status: "new" });
    expectOk(await steps.uploadWithId(ctxFor(id, [png()])));
    const puts = blobs.puts;
    const rows = expectOk(await db.findMany("media_items", {})).items;

    expect(await plan(steps, id)).toEqual({ status: "unchanged", existingId: id });
    expect(await plan(steps, id, png("a.png", OTHER_PNG))).toEqual({
      status: "conflict",
      existingId: id,
      reason: "exists",
    });
    const other = randomUUID();
    expect(await plan(steps, other)).toEqual({ status: "unchanged", existingId: id, reason: "same-file" });
    expect(await plan(steps, other, png("a.png", OTHER_PNG))).toEqual({
      status: "conflict",
      existingId: id,
      reason: "location",
    });
    expect(await plan(steps, other, png("a.png"), "elsewhere")).toEqual({ status: "new" });

    expect(blobs.puts).toBe(puts);
    expect(expectOk(await db.findMany("media_items", {})).items).toEqual(rows);
    expect(expectOk(await db.findMany("media_folders", {})).items).toHaveLength(0);
  });

  it("refuses a file media.upload would refuse", async () => {
    const { steps } = await setup({ maxBytes: 10 });
    expect(expectErr(await steps.planImport(ctxFor(randomUUID(), [png()])), "PAYLOAD_TOO_LARGE").status).toBe(413);
  });

  it("refuses a provenance media.uploadWithId would refuse", async () => {
    const { steps } = await setup();
    expect(
      expectErr(await steps.planImport(ctxFor(randomUUID(), [png()], { provenance: "robot" })), "VALIDATION").status,
    ).toBe(400);
    expect(
      expectErr(await steps.uploadWithId(ctxFor(randomUUID(), [png()], { provenance: "robot" })), "VALIDATION").status,
    ).toBe(400);
    expect(await plan(steps, randomUUID())).toEqual({ status: "new" });
  });
});
