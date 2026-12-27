import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Corrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { EXTENSION_BY_TYPE } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context, type StepResult } from "@michaelthielemann/kestrel/context";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createMediaDefault, nameFor, type Config } from "./impl.ts";
import module from "./module.ts";

const quiet: Logger = { step() {}, info() {}, error() {} };
const CONFIG: Config = {
  allowedTypes: ["text/*", "image/*"],
  deniedTypes: [],
  maxBytes: 4096,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  replaceOriginals: true,
};
const LONG = "n".repeat(300);
const CUT = "n".repeat(196);

const file = (filename: string, contentType = "text/plain") => ({
  field: "file",
  filename,
  contentType,
  data: new TextEncoder().encode(filename),
});

async function setUp() {
  const steps = module.steps!(await createMediaDefault(CONFIG, createFakeBlobstore(), createFakePersistence(), quiet));
  const context = (own: Partial<Pick<Context, "files" | "params" | "payload">>): Context =>
    createContext({ trigger: { kind: "http", name: "t" }, ...own });
  const answerOf = (done: StepResult) =>
    boundaryCast<{
      id: string;
      filename: string;
      items?: Array<{ filename: string }>;
      errors?: unknown[];
      _corrected?: Corrections;
    }>(expectOk(done).result, "host");
  return {
    steps,
    context,
    upload: async (names: ReturnType<typeof file>[], payload: Record<string, unknown> = {}) =>
      answerOf(await steps.upload(context({ files: names, payload }))),
    uploadWithId: async (one: ReturnType<typeof file>) =>
      answerOf(
        await steps.uploadWithId(context({ files: [one], params: { id: randomUUID() }, payload: { folder: "other" } })),
      ),
    rename: async (id: string, payload: Record<string, unknown>) =>
      answerOf(await steps.update(context({ params: { id }, payload }))),
  };
}

describe("media/default: a file name stored in another form than it was sent", () => {
  it.each([
    ["nothing", "photo-1.txt", "text/plain", "photo-1.txt", []],
    ["its characters", "M\u00fcller & S\u00f6hne.txt", "text/plain", "Mueller-Soehne.txt", ["address-form"]],
    ["its extension", "photo.JPEG", "image/jpeg", "photo.jpg", ["address-form"]],
    ["the folders before it", "some/folder/a.txt", "text/plain", "a.txt", ["address-form"]],
    [
      "its dots, when what stands behind the last one is no file extension",
      "Protokoll 12.03.2026",
      "image/png",
      "Protokoll-12-03-2026.png",
      ["address-form"],
    ],
    [
      "the extension of another type",
      "Protokoll 12.03.2026.PDF",
      "image/png",
      "Protokoll-12-03-2026.png",
      ["address-form"],
    ],
    [
      "its length, without an extension",
      `a.${"b".repeat(240)}`,
      "text/plain",
      `a-${"b".repeat(194)}.txt`,
      ["address-form", "shortened"],
    ],
    [
      "letters of another script, which stay",
      "\u4f1a\u8bae 2026.txt",
      "text/plain",
      "\u4f1a\u8bae-2026.txt",
      ["address-form"],
    ],
    ["signs no address takes", "Fest \u{1F389} (1).txt", "text/plain", "Fest-1.txt", ["address-form"]],
    ["its length", `${LONG}.txt`, "text/plain", `${CUT}.txt`, ["shortened"]],
    [
      "its characters and its length",
      `\u00e4 ${LONG}.txt`,
      "text/plain",
      `ae-${"n".repeat(193)}.txt`,
      ["address-form", "shortened"],
    ],
    [
      "its length, by the characters it is stored with",
      `${"\u00fc".repeat(100)}.txt`,
      "text/plain",
      `${"ue".repeat(98)}.txt`,
      ["address-form", "shortened"],
    ],
  ])("says what an upload changed: %s", async (_name, sent, contentType, stored, changes) => {
    const { upload, uploadWithId } = await setUp();
    const corrected =
      changes.length === 0
        ? undefined
        : { corrections: [{ path: "/files/0/filename", written: stored, changes }], total: 1 };
    for (const run of [
      () => upload([file(sent, contentType)]),
      () => upload([file(sent, contentType)]),
      () => uploadWithId(file(sent, contentType)),
    ]) {
      const answer = await run();
      expect(answer.filename).toBe(stored);
      expect(answer._corrected).toEqual(corrected);
    }
  });

  it.each([
    ["in the middle", "a\u0007b.txt", "a-b.txt", ["control-characters", "address-form"], ["U+0007"]],
    ["at the start", "\u0000a.txt", "a.txt", ["control-characters"], ["U+0000"]],
    [
      "of several kinds, each named once",
      "\ud800\u0000\u0000a.txt",
      "a.txt",
      ["control-characters"],
      ["U+D800", "U+0000"],
    ],
    [
      "in a name over the length",
      `\u0007${"n".repeat(230)}.txt`,
      `${CUT}.txt`,
      ["control-characters", "shortened"],
      ["U+0007"],
    ],
    [
      "in a name over the length with other signs",
      `\u00e4\u0000 ${"n".repeat(230)}.txt`,
      `ae-${"n".repeat(193)}.txt`,
      ["control-characters", "address-form", "shortened"],
      ["U+0000"],
    ],
  ])(
    "names the control characters of a file name on every way, once per file: %s",
    async (_name, sent, stored, changes, removed) => {
      const { upload, uploadWithId, rename } = await setUp();
      const corrected = (path: string) => ({ corrections: [{ path, written: stored, changes, removed }], total: 1 });
      const { id } = await upload([file("other.txt")], { folder: "renamed" });
      expect(await upload([file(sent)])).toMatchObject({
        filename: stored,
        _corrected: corrected("/files/0/filename"),
      });
      expect(await uploadWithId(file(sent))).toMatchObject({
        filename: stored,
        _corrected: corrected("/files/0/filename"),
      });
      expect(await rename(id, { filename: sent })).toMatchObject({
        filename: stored,
        _corrected: corrected("/filename"),
      });
    },
  );

  it("names a text corrected in a provenance whose paths are very long together, on every way that takes one", async () => {
    const { steps, context, upload } = await setUp();
    const { id } = await upload([file("a.txt")]);
    const provenance = JSON.stringify({
      origin: "human",
      ["k".repeat(9000)]: Array.from({ length: 1000 }, () => "x"),
      tool: "x\u0000",
    });
    const ways = [
      () => steps.upload(context({ files: [file("b.txt")], payload: { provenance } })),
      () =>
        steps.uploadWithId(context({ files: [file("c.txt")], params: { id: randomUUID() }, payload: { provenance } })),
      () => steps.replace(context({ files: [file("d.txt")], params: { id }, payload: { provenance } })),
      () => steps.update(context({ params: { id }, payload: { provenance } })),
    ];
    for (const way of ways) {
      const answer = boundaryCast<{ provenance: unknown; _corrected: Corrections }>(
        expectOk(await way()).result,
        "host",
      );
      expect(answer.provenance).toEqual({ origin: "human", tool: "x" });
      expect(answer._corrected.corrections).toContainEqual({
        path: "/provenance/tool",
        written: "x",
        changes: ["control-characters"],
        removed: ["U+0000"],
      });
    }
  });

  it("judges the length of a new name without its control characters", async () => {
    const { steps, context, upload, rename } = await setUp();
    const { id } = await upload([file("a.txt")]);
    expect(await rename(id, { filename: `${"\u0007".repeat(20)}${"n".repeat(250)}` })).toMatchObject({
      filename: "n".repeat(200),
      _corrected: { corrections: [{ changes: ["control-characters", "shortened"], removed: ["U+0007"] }] },
    });
    expect(
      expectErr(
        await steps.update(context({ params: { id }, payload: { filename: `\u0007${"n".repeat(256)}` } })),
        "VALIDATION",
      ).details,
    ).toMatchObject({ reason: "too-long", field: "filename", limit: 255 });
  });

  it("points at the place of the file in the request and leaves out a file that was not stored", async () => {
    const { upload } = await setUp();
    const { items, _corrected } = await upload(
      [file("a.txt"), file("b.exe", "application/x-msdownload"), file("c c.txt")],
      { folder: "plans " },
    );
    expect(items?.map(({ filename }) => filename)).toEqual(["a.txt", "c-c.txt"]);
    expect(_corrected).toEqual({
      corrections: [
        { path: "/folder", written: "plans", changes: ["edge-white-space"] },
        { path: "/files/2/filename", written: "c-c.txt", changes: ["address-form"] },
      ],
      total: 2,
    });
  });

  it("names the shortened ones first, so that a large upload of formed names does not leave them out", async () => {
    const { upload } = await setUp();
    const formed = Array.from({ length: 60 }, (_, i) => file(`photo ${i}.txt`));
    const { _corrected } = await upload([...formed, file(`${LONG}.txt`)]);
    expect(_corrected?.total).toBe(61);
    expect(_corrected?.corrections.slice(0, 2)).toEqual([
      { path: "/files/60/filename", written: `${CUT}.txt`, changes: ["shortened"] },
      { path: "/files/0/filename", written: "photo-0.txt", changes: ["address-form"] },
    ]);
  });

  it("says what a rename changed, in the order of the body", async () => {
    const { upload, rename } = await setUp();
    const { id } = await upload([file("a.txt")]);
    expect(await rename(id, { filename: "b.txt" })).not.toHaveProperty("_corrected");
    expect(await rename(id, { filename: "gr\u00fcn.TXT", folder: "/plans" })).toMatchObject({
      filename: "gruen.TXT",
      _corrected: {
        corrections: [
          { path: "/filename", written: "gruen.TXT", changes: ["address-form"] },
          { path: "/folder", written: "plans", changes: ["address-form"] },
        ],
        total: 2,
      },
    });
    expect(await rename(id, { filename: "Protokoll 12.03.2026" })).toMatchObject({
      filename: "Protokoll-12.03.2026",
      _corrected: {
        corrections: [{ path: "/filename", written: "Protokoll-12.03.2026", changes: ["address-form"] }],
        total: 1,
      },
    });
    expect(await rename(id, { filename: `${"n".repeat(100)}.${"x".repeat(150)}` })).toMatchObject({
      filename: `${"n".repeat(100)}.${"x".repeat(99)}`,
      _corrected: { corrections: [{ changes: ["shortened"] }] },
    });
    expect(await rename(id, { filename: "\u4f1a\u8bae\u2603.txt" })).toMatchObject({
      filename: "\u4f1a\u8bae-.txt",
      _corrected: { corrections: [{ changes: ["address-form"] }] },
    });
    expect(await rename(id, { filename: `${"n".repeat(230)}.txt` })).toMatchObject({
      _corrected: { corrections: [{ path: "/filename", written: `${CUT}.txt`, changes: ["shortened"] }], total: 1 },
    });
  });
});

describe("media/default: a name the folder holds already", () => {
  const refusal = (done: StepResult) => expectErr(done, "CONFLICT");

  it("names the stored name, and says when the sent one was shortened to it", async () => {
    const { steps, context, upload, rename } = await setUp();
    const { id } = await upload([file(`${LONG}1.txt`)]);
    const details = { reason: "name-taken", collection: "media_items", field: "location", filename: `${CUT}.txt` };
    const cut = refusal(await steps.upload(context({ files: [file(`${LONG}2.txt`)] })));
    expect(cut).toMatchObject({
      message: `media/default: ${CUT}.txt already exists, and the name that was sent is shortened to it`,
      details: { ...details, shortened: true },
      hint: "give the file a shorter name of its own, or choose another folder",
    });
    expect(
      refusal(await steps.uploadWithId(context({ files: [file(`${LONG}3.txt`)], params: { id: randomUUID() } })))
        .details,
    ).toEqual({ ...details, shortened: true });
    expect(
      refusal(
        await steps.upload(context({ files: [{ ...file(`${CUT}.txt`), data: new TextEncoder().encode("other") }] })),
      ).details,
    ).toEqual(details);

    const { id: other } = await upload([file("b.txt")]);
    expect(
      refusal(await steps.update(context({ params: { id: other }, payload: { filename: `${"n".repeat(230)}.txt` } })))
        .details,
    ).toEqual({ ...details, shortened: true });
    expect(await rename(id, { filename: "a.txt" })).toMatchObject({ filename: "a.txt" });
    expect(
      refusal(await steps.update(context({ params: { id: other }, payload: { filename: "a.txt" } }))).details,
    ).toEqual({ ...details, filename: "a.txt" });
  });

  it("says so for the file of an upload of several", async () => {
    const { upload } = await setUp();
    const { errors } = await upload([file(`${LONG}1.txt`), file(`${LONG}2.txt`), file("a.txt")]);
    expect(errors).toMatchObject([
      {
        status: 409,
        filename: `${LONG}2.txt`,
        details: { reason: "name-taken", filename: `${CUT}.txt`, shortened: true },
      },
    ]);
  });
});

describe("media/default: a name in the form it is stored in", () => {
  it("is formed to itself, so an upload, an import or a restore of a stored item keeps its name", () => {
    for (const [type, extension] of Object.entries(EXTENSION_BY_TYPE)) {
      for (const sent of [
        "Protokoll 12.03.2026",
        "photo.jpeg",
        `a.${"b".repeat(240)}`,
        `${LONG}.tar.gz`,
        "\u4f1a\u8bae",
      ]) {
        const stored = nameFor(sent, type, true);
        expect(stored.endsWith(`.${extension}`)).toBe(true);
        expect(nameFor(stored, type, true)).toBe(stored);
      }
      expect(nameFor(`Protokoll-12-03.${extension}`, type, true)).toBe(`Protokoll-12-03.${extension}`);
    }
  });

  it("is left alone for an item stored without the ending its name had, also when the same file is sent again", async () => {
    const db = createFakePersistence();
    const media = await createMediaDefault(CONFIG, createFakeBlobstore(), db, quiet);
    const sent = file("Protokoll 12.03.2026");
    const { item } = expectOk(await media.upload({ ...sent, filename: "Protokoll-12-03.txt" }));
    const again = expectOk(await media.upload(sent));
    expect(again).toMatchObject({ created: true, item: { filename: "Protokoll-12-03-2026.txt" } });
    expect(expectOk(await media.get(item.id))).toMatchObject({
      filename: "Protokoll-12-03.txt",
      key: `media/${item.id}/Protokoll-12-03.txt`,
    });
    expect(expectOk(await media.planImport(item.id, { ...sent, filename: item.filename }))).toEqual({
      status: "unchanged",
      existingId: item.id,
    });
  });
});
