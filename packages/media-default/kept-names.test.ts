import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext } from "@michaelthielemann/kestrel/context";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createMediaDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { correctFileName, nameFor } from "./names.ts";

const bytes = new TextEncoder().encode("hello");

function library() {
  return createMediaDefault(
    configSchema.parse({ allowedTypes: ["*/*"] }),
    createFakeBlobstore(),
    createFakePersistence(),
    silentLogger,
  );
}

const upload = async (media: Awaited<ReturnType<typeof library>>, filename: string, contentType = "text/plain") =>
  expectOk(await media.upload({ filename, contentType, data: bytes })).item;

describe("a file name keeps what storage and address take", () => {
  it.each([
    ["фото.jpg", "фото.jpg", []],
    ["会议 2026.txt", "会议-2026.txt", ["address-form"]],
    ["हिन्दी ไฟล์.txt", "हिन्दी-ไฟล์.txt", ["address-form"]],
    ["a.jpg ", "a.jpg", ["edge-white-space"]],
    ["  a.jpg", "a.jpg", ["edge-white-space"]],
    ["🎉.png", "file.png", ["address-form"]],
    ["a\u200b\u3164b.txt", "a-b.txt", ["address-form"]],
    ["x\u2603\u0301.txt", "x-.txt", ["address-form"]],
    ["\u0301.txt", "file.txt", ["address-form"]],
    ["\u0438\u0306.txt", "\u0439.txt", ["unicode-form"]],
    ["\u304b\u3099.txt", "\u304c.txt", ["unicode-form"]],
    ["\u1112\u1161\u11ab.txt", "\ud55c.txt", ["unicode-form"]],
    ["Mu\u0308ller \u0438\u0306.txt", "Mueller-\u0439.txt", ["unicode-form", "address-form"]],
  ])("stores %j as %j", (sent, value, changes) => {
    expect(correctFileName(sent)).toEqual({ value, changes });
  });

  it("cuts a name of many bytes between two characters, and says so", () => {
    const { value, changes } = correctFileName(`${"ф".repeat(150)}.txt`);
    expect([value, new TextEncoder().encode(value).length, changes]).toEqual([
      `${"ф".repeat(98)}.txt`,
      200,
      ["shortened"],
    ]);
    expect(correctFileName(`a${"\u{20000}".repeat(60)}.txt`).value).toBe(`a${"\u{20000}".repeat(48)}.txt`);
  });

  it.each([
    ["x-html.bin", "application/x-unlisted"],
    ["фото.jpg", "image/jpeg"],
    ["my.data.zip", "application/x-unlisted"],
    [`${"n".repeat(195)}-n.txt`, "text/plain"],
  ])("gives the name an upload of %j stored to the same upload of that name", (sent, contentType) => {
    const stored = nameFor(sent, contentType);
    expect(nameFor(stored, contentType)).toBe(stored);
  });

  it("uploads under the letters of the name and answers an address a request line takes", async () => {
    const media = await library();
    const item = await upload(media, "фото.txt");
    expect([item.filename, item.key.endsWith("/фото.txt")]).toEqual(["фото.txt", true]);
    expect(media.toPublicItem(item).path).toBe(`/media/${item.id}/%D1%84%D0%BE%D1%82%D0%BE.txt`);
  });

  it("renames without the white space at the edges", async () => {
    const media = await library();
    const item = await upload(media, "a.txt");
    expect(expectOk(await media.update(item.id, { filename: "b.txt " }))?.filename).toBe("b.txt");
  });

  it.each(["report.v2.txt", "Über uns", "фото"])(
    "keeps the name %j of a renamed item when the item is taken over under it",
    async (renamed) => {
      const source = await library();
      const item = await upload(source, "a.txt");
      const { filename } = expectOk(await source.update(item.id, { filename: renamed }))!;
      const target = await library();
      const taken = expectOk(
        await target.uploadWithId(
          randomUUID(),
          { filename, contentType: "text/plain", data: bytes },
          "",
          undefined,
          false,
          filename,
        ),
      );
      expect(taken.item.filename).toBe(filename);
      expect(
        expectOk(
          await target.planImport(
            taken.item.id,
            { filename, contentType: "text/plain", data: bytes },
            "",
            undefined,
            false,
            filename,
          ),
        ),
      ).toMatchObject({ status: "unchanged" });
    },
  );
});

describe("a name an item is taken over under", () => {
  it("is named at body.filename when it is corrected", async () => {
    const media = await library();
    const ctx = createContext({
      trigger: { kind: "http", name: "t" },
      params: { id: randomUUID() },
      payload: { filename: "a b.txt" },
      files: [{ field: "file", filename: "a.txt", contentType: "text/plain", data: bytes }],
    });
    const answer = await module.steps!(media).uploadWithId(ctx);
    expect(answer).toMatchObject({
      ok: true,
      value: {
        result: { filename: "a-b.txt", _corrected: { corrections: [{ path: "/filename", written: "a-b.txt" }] } },
      },
    });
  });
});
