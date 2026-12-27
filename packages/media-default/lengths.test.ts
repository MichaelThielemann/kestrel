import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LENGTH_LIMITS } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Result } from "@michaelthielemann/kestrel/result";
import { COLLECTION, createMediaDefault, FOLDERS, type Config, type MediaError } from "./impl.ts";
import module from "./module.ts";

const quiet: Logger = { step() {}, info() {}, error() {} };
const CONFIG: Config = {
  allowedTypes: ["text/*"],
  deniedTypes: [],
  maxBytes: 4096,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  replaceOriginals: true,
};
const EMOJI = "\u{1F600}";
const { mediaFolder: FOLDER, fileName: NAME, aiTool: TOOL } = LENGTH_LIMITS;

type Way = () => Promise<Result<unknown, MediaError>>;

const file = (filename = "a.txt", text = "a") => ({
  field: "file",
  filename,
  contentType: "text/plain",
  data: new TextEncoder().encode(text),
});
const refused = (field: string, length: number, limit: number) => ({
  message: `media/default: ${field} has ${length} characters, more than the ${limit} allowed`,
  details: { reason: "too-long", field, limit },
  hint: `shorten it to at most ${limit} characters`,
});

async function setUp() {
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  const media = await createMediaDefault(CONFIG, blobs, db, quiet);
  const steps = module.steps!(media);
  const context = (payload: Record<string, unknown>, own: Partial<Pick<Context, "files" | "params">> = {}): Context =>
    createContext({ trigger: { kind: "http", name: "t" }, payload, ...own });
  return { db, blobs, media, steps, context };
}

describe("media/default: the length of a folder", () => {
  it("takes 1024 characters on every way and refuses one more, by the corrected name", async () => {
    const { media, steps, context } = await setUp();
    const item = expectOk(await media.upload(file("start.txt"))).item;
    expectOk(await media.createFolder("start"));
    const ways = (folder: string, name: string) => [
      { field: "path", run: () => steps.createFolder(context({ path: folder })) },
      { field: "folder", run: () => steps.upload(context({ folder }, { files: [file(`${name}1.txt`)] })) },
      {
        field: "folder",
        run: () =>
          steps.uploadWithId(context({ folder }, { files: [file(`${name}2.txt`)], params: { id: randomUUID() } })),
      },
      {
        field: "folder",
        run: () =>
          steps.planImport(context({ folder }, { files: [file(`${name}3.txt`)], params: { id: randomUUID() } })),
      },
      { field: "folder", run: () => steps.update(context({ folder }, { params: { id: item.id } })) },
    ];
    const long = "f".repeat(FOLDER + 1);
    for (const { field, run } of ways(long, "long"))
      expect(expectErr(await run(), "VALIDATION")).toMatchObject(refused(field, FOLDER + 1, FOLDER));
    expect(
      expectErr(await steps.renameFolder(context({ path: long }, { params: { path: "start" } })), "VALIDATION"),
    ).toMatchObject(refused("path", FOLDER + 1, FOLDER));
    expect(expectOk(await media.folders()).map(({ folder }) => folder)).toEqual(["start"]);

    const fitting = `/ ${"f".repeat(FOLDER - 2)} // g `;
    for (const { run } of ways(fitting, "fits")) expectOk(await run());
    expectOk(await steps.renameFolder(context({ path: "r".repeat(FOLDER) }, { params: { path: "start" } })));
    expect(expectOk(await media.folders()).map(({ folder }) => folder.length)).toEqual([FOLDER - 2, FOLDER, FOLDER]);
  });

  it("counts a character outside the first 65536 once, so such a name is refused for its characters and not for its length", async () => {
    const { media } = await setUp();
    expect(expectErr(await media.createFolder(EMOJI.repeat(FOLDER)), "VALIDATION").message).toContain("invalid folder");
    expect(expectErr(await media.createFolder(EMOJI.repeat(FOLDER + 1)), "VALIDATION")).toMatchObject(
      refused("path", FOLDER + 1, FOLDER),
    );
  });

  it("refuses to rename a folder when a folder inside it would get too long, before anything moves", async () => {
    const { media } = await setUp();
    const inner = `a/${"b".repeat(FOLDER - 10)}`;
    expectOk(await media.upload(file(), inner));
    expectOk(await media.createFolder(`${inner}/c`));
    const error = expectErr(await media.renameFolder("a", "a-longer-name"), "VALIDATION");
    expect(error).toMatchObject({
      message:
        "media/default: a folder inside a would have 1030 characters, more than the 1024 allowed, so nothing was renamed",
      details: { reason: "too-long", field: "path", limit: FOLDER },
      hint: "choose a name that is at least 6 characters shorter",
    });
    expect(
      expectOk(await media.folders())
        .map(({ folder }) => folder)
        .sort(),
    ).toEqual(["a", inner, `${inner}/c`]);
    expect(expectOk(await media.renameFolder("a", "a-longe"))?.moved).toBe(1);
  });

  it("goes on using a longer folder that is stored", async () => {
    const { db, media } = await setUp();
    const folder = `old/${"f".repeat(FOLDER)}`;
    expectOk(await db.createOne(FOLDERS, { path: folder, createdAt: 1 }));
    expect(expectOk(await media.createFolder(folder))).toEqual({ folder, count: 0 });
    const item = expectOk(await media.upload(file(), folder)).item;
    expect(expectOk(await media.update(item.id, { folder, filename: "b.txt" }))).toMatchObject({
      folder,
      filename: "b.txt",
    });
    expectOk(await media.replace(item.id, file("c.txt", "c")));
    expectOk(await media.trash([item.id]));
    expectOk(await media.restore([item.id]));
    expect(expectOk(await media.renameFolder("old", "o"))?.moved).toBe(1);
  });
});

describe("media/default: the length of a file name", () => {
  it("refuses a rename to more than 255 characters, by the name without the folders before it", async () => {
    const { steps, media, context } = await setUp();
    const { id } = expectOk(await media.upload(file("start.txt"))).item;
    const rename = (filename: string) => steps.update(context({ filename }, { params: { id } }));
    for (const filename of [`${EMOJI.repeat(NAME - 4)}.txt`, `some/folder/${"n".repeat(NAME - 4)}.txt`])
      expectOk(await rename(filename));
    expect(expectErr(await rename(`${EMOJI.repeat(NAME - 3)}.txt`), "VALIDATION")).toMatchObject(
      refused("filename", NAME + 1, NAME),
    );
  });

  it("refuses no upload for the length of its name", async () => {
    const { media } = await setUp();
    const filename = `${"n".repeat(5000)}.txt`;
    const stored = `${"n".repeat(196)}.txt`;
    expect(expectOk(await media.upload(file(filename), "one")).item.filename).toBe(stored);
    expect(expectOk(await media.uploadWithId(randomUUID(), file(filename), "two")).item.filename).toBe(stored);
    expect(expectOk(await media.planImport(randomUUID(), file(filename), "three"))).toEqual({ status: "new" });
  });

  it("replaces a file whatever the new one is called, since the item keeps its name", async () => {
    const { media } = await setUp();
    const item = expectOk(await media.upload(file("start.txt"))).item;
    expect(expectOk(await media.replace(item.id, file(`${"n".repeat(NAME)}.txt`, "b")))?.item.filename).toBe(
      "start.txt",
    );
  });

  it.each([
    ["Chinese", "\u6f22".repeat(NAME)],
    ["Chinese, with an extension", `${"\u6f22".repeat(NAME - 4)}.txt`],
    ["German", `${"\u00e4".repeat(NAME - 4)}.txt`],
    ["emoji", EMOJI.repeat(NAME)],
  ])(
    "stores a file whose name has 255 characters under a key well within the 1024 bytes a store takes: %s",
    async (_name, filename) => {
      const { media, blobs } = await setUp();
      const { id, filename: stored } = expectOk(await media.upload(file(filename), "f".repeat(FOLDER))).item;
      const [key = ""] = expectOk(await blobs.list("")).map((blob) => blob.key);
      expect(key).toBe(`${CONFIG.prefix}${id}/${stored}`);
      expect(stored).toMatch(/^[\p{L}\p{N}_.-]+$/u);
      expect(Buffer.byteLength(key)).toBeLessThanOrEqual(CONFIG.prefix.length + 36 + 1 + 200);
    },
  );
});

describe("media/default: the length of the AI tool and its model", () => {
  const limit = TOOL;

  it("takes 200 characters on every way and refuses one more", async () => {
    const { media } = await setUp();
    const item = expectOk(await media.upload(file("start.txt"))).item;
    for (const member of ["tool", "model"]) {
      const ways = (name: string, folder: string): Way[] => {
        const provenance = { origin: "ai", [member]: name };
        return [
          () => media.update(item.id, { provenance }),
          () => media.upload(file(`${member}.txt`), folder, JSON.stringify(provenance)),
          () => media.uploadWithId(randomUUID(), file(`${member}-2.txt`), folder, provenance),
          () => media.planImport(randomUUID(), file(`${member}-3.txt`), folder, provenance),
          () => media.replace(item.id, file("start.txt", `${member}${name}`), provenance),
        ];
      };
      for (const run of ways(EMOJI.repeat(limit), "fits")) expectOk(await run());
      for (const run of ways(EMOJI.repeat(limit + 1), "long"))
        expect(expectErr(await run(), "VALIDATION")).toMatchObject(refused(`provenance.${member}`, limit + 1, limit));
    }
    expect(expectOk(await media.folders()).map(({ folder }) => folder)).toEqual(["fits"]);
  });

  it("counts the tool and the model of a text the same way", async () => {
    const { media } = await setUp();
    const { id } = expectOk(await media.upload(file("start.txt"))).item;
    const origin = (tool: string) => ({ alt: "A lake", textOrigin: { alt: { kind: "ai", tool, model: "m" } } });
    expect(expectOk(await media.update(id, origin(EMOJI.repeat(limit))))?.textOrigin.alt?.tool).toBe(
      EMOJI.repeat(limit),
    );
    expectErr(await media.update(id, origin(EMOJI.repeat(limit + 1))), "VALIDATION");
  });

  it("keeps a longer tool that is stored when it is sent back unchanged", async () => {
    const { db, media } = await setUp();
    const { id } = expectOk(await media.upload(file("start.txt"))).item;
    const provenance = { origin: "ai", tool: "t".repeat(limit + 1) };
    expectOk(await db.updateOne(COLLECTION, id, { provenance }));
    expect(expectOk(await media.update(id, { filename: "b.txt", provenance }))?.provenance).toEqual(provenance);
    expect(
      expectErr(await media.update(id, { provenance: { ...provenance, model: "m".repeat(limit + 1) } }), "VALIDATION")
        .details,
    ).toEqual({ reason: "too-long", field: "provenance.model", limit });
  });
});

describe("media/default: the length of a text", () => {
  it("counts a character outside the first 65536 once", async () => {
    const { media } = await setUp();
    const { id } = expectOk(await media.upload(file("start.txt"))).item;
    expect(expectOk(await media.update(id, { alt: EMOJI.repeat(2000) }))?.alt).toBe(EMOJI.repeat(2000));
    expectErr(await media.update(id, { alt: EMOJI.repeat(2001) }), "VALIDATION");
  });
});
