import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { definePipeline } from "@michaelthielemann/kestrel";
import type { Context } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createMediaDefault, type Config } from "./impl.ts";
import module from "./module.ts";

const CONFIG: Config = {
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 1000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  uploadStaleAfterMs: 900_000,
  anonymousList: "ids",
  replaceOriginals: true,
};
const ID = "00000000-0000-4000-8000-000000000001";
const KEYS = [`media/${ID}/statute.pdf`, `site/media/${ID}/statute.pdf`];
const pdf = (text: string) => ({
  filename: "statute.pdf",
  contentType: "application/pdf",
  data: new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF`),
});
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function world() {
  const blobs = createFakeBlobstore();
  const db = createFakePersistence();
  const clock = { at: 1000 };
  const start = () => createMediaDefault(CONFIG, blobs, db, silentLogger, () => clock.at);
  const media = await start();
  expectOk(await media.uploadWithId(ID, pdf("old"), "docs"));
  const stored = async () => {
    const texts: Array<string | undefined> = [];
    for (const key of KEYS)
      texts.push(new TextDecoder().decode(expectOk(await blobs.get(key)) ?? undefined).split("\n")[1]);
    return texts;
  };
  return { blobs, clock, start, media, stored };
}

describe("media/default replace sent again after one that did not finish", () => {
  const died = async () => {
    const w = await world();
    const put = w.blobs.put.bind(w.blobs);
    let reached = (): void => undefined;
    const stopped = new Promise<void>((resolve) => (reached = resolve));
    w.blobs.put = (key, ...rest) => {
      if (!key.startsWith("site/")) return put(key, ...rest);
      reached();
      return new Promise(() => undefined);
    };
    void w.media.replace(ID, pdf("new"));
    await stopped;
    w.blobs.put = put;
    w.clock.at += CONFIG.uploadStaleAfterMs + 1;
    return { ...w, media: await w.start() };
  };
  const unrestored = async () => {
    const w = await world();
    const put = w.blobs.put.bind(w.blobs);
    let puts = 0;
    w.blobs.put = async (key, ...rest) =>
      (puts += 1) === 1 ? put(key, ...rest) : err(failure("TRANSIENT", "the store is down"));
    await w.media.replace(ID, pdf("new"));
    w.blobs.put = put;
    return w;
  };

  for (const [name, prepare] of Object.entries({
    "whose process died between the two files": died,
    "whose earlier file could not be put back": unrestored,
  }))
    for (const text of ["old", "new"])
      it(`stores the ${text} file in both places after a replacement ${name}`, async () => {
        const w = await prepare();
        expect(expectOk(await w.media.replace(ID, pdf(text)))?.replaced).toBe(true);
        expect(await w.stored()).toEqual([text, text]);
        expect(expectOk(await w.media.get(ID))?.checksum).toBe(sha(pdf(text).data));
        expect(expectOk(await w.media.checksumsOf([ID]))).toEqual([
          { id: ID, checksums: [sha(pdf(text).data)], replaced: true },
        ]);
      });

  it("names no checksum for an item whose bytes may not be those of its row", async () => {
    const w = await unrestored();
    expect(expectOk(await w.media.checksumsOf([ID]))).toEqual([]);
  });

  it("stores the file again when the original is not what the row records, and puts back a missing public copy", async () => {
    const w = await world();
    const [original, copy] = KEYS;
    expectOk(await w.blobs.put(original ?? "", pdf("two").data, { contentType: "application/pdf" }));
    expect(expectOk(await w.media.replace(ID, pdf("old")))?.replaced).toBe(true);
    expectOk(await w.blobs.remove(copy ?? ""));
    expect(expectOk(await w.media.replace(ID, pdf("old")))?.replaced).toBe(false);
    expect(await w.stored()).toEqual(["old", "old"]);
  });
});

describe("media/default replace and the steps behind it", () => {
  const pipeline = definePipeline({ name: "replaceMedia", steps: ["media.replace", "events.emit"] });
  const send = async (failing: number) => {
    const { media } = await world();
    const emitted: number[] = [];
    const statuses: number[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const run = await runPipeline(
        pipeline,
        { params: { id: ID }, files: [{ field: "file", ...pdf("new") }] },
        {
          modules: [{ module, instance: media }],
          steps: {
            "events.emit": async (ctx: Context) => {
              if (attempt === failing) return ctx.fail("TRANSIENT", "the queue is not writable");
              emitted.push(attempt);
              return ok(ctx);
            },
          },
        },
      );
      statuses.push(run.status);
    }
    return { emitted, statuses };
  };

  it("announces a stored file with the next request when the first could not", async () => {
    expect(await send(1)).toEqual({ emitted: [2], statuses: [503, 200] });
  });

  it("announces again when a request is repeated with the stored bytes", async () => {
    expect(await send(0)).toEqual({ emitted: [1, 2], statuses: [200, 200] });
  });
});
