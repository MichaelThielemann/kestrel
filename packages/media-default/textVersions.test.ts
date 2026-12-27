import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import mediaModule from "./module.ts";
import { COLLECTION, createMediaDefault, type Config } from "./impl.ts";

const quiet: Logger = { step() {}, info() {}, error() {} };
const CONFIG: Config = {
  allowedTypes: ["image/*"],
  deniedTypes: [],
  maxBytes: 100,
  locales: ["de", "en"],
  defaultLocale: "de",
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  anonymousList: "ids",
  replaceOriginals: true,
  stripImageMetadata: false,
};
const PNG = { filename: "lake.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]) };
const SUGGESTED = { kind: "ai", tool: "Caption helper", model: "vision-small-2" } as const;

async function seeded(wrap: (db: Persistence) => Persistence = (db) => db) {
  const db = createFakePersistence();
  const media = await createMediaDefault(CONFIG, createFakeBlobstore(), wrap(db), quiet, () => 7);
  const { item } = expectOk(await media.upload(PNG));
  return { media, db, id: item.id, updatedAt: item.updatedAt };
}

const versionOf = (item: { updatedAt: number } | null): number => item?.updatedAt ?? -1;

describe("media/default texts written against the version that was read", () => {
  it("refuses a change from an outdated read, names the stored version and writes nothing", async () => {
    const { media, id, updatedAt } = await seeded();
    const theirs = expectOk(await media.update(id, { alt: "A lake at dawn" }, "en", { expectedUpdatedAt: updatedAt }));
    const refused = expectErr(
      await media.update(id, { alt: "A pond", title: "Pond" }, "en", { expectedUpdatedAt: updatedAt }),
      "CONFLICT",
    );
    expect(refused.details).toEqual({ reason: "stale", updatedAt: theirs?.updatedAt });
    expect(expectOk(await media.get(id, "en"))).toMatchObject({
      alt: "A lake at dawn",
      title: null,
      updatedAt: theirs?.updatedAt,
    });
    expect(
      versionOf(expectOk(await media.update(id, { alt: "A pond" }, "en", { expectedUpdatedAt: versionOf(theirs) }))),
    ).toBeGreaterThan(versionOf(theirs));
  });

  it("gives two changes within one millisecond different versions, so the second reader is refused", async () => {
    const { media, id } = await seeded();
    const first = expectOk(await media.update(id, { alt: "A lake" }, "en"));
    const second = expectOk(await media.update(id, { alt: "A pond" }, "en"));
    expect(versionOf(second)).toBeGreaterThan(versionOf(first));
    expectErr(await media.update(id, { alt: "A puddle" }, "en", { expectedUpdatedAt: versionOf(first) }), "CONFLICT");
  });

  it("moves the version on with a rename, a move, a renamed folder, a replaced file and a trip through the trash, within one millisecond too", async () => {
    const { media, id, updatedAt } = await seeded();
    const versions = [updatedAt];
    const note = async () => versions.push(versionOf(expectOk(await media.get(id))));
    expectOk(await media.update(id, { filename: "pond.png" }));
    await note();
    expectOk(await media.update(id, { folder: "trips" }));
    await note();
    expectOk(await media.renameFolder("trips", "journeys"));
    await note();
    expectOk(await media.replace(id, { ...PNG, data: new Uint8Array([4, 5, 6]) }));
    await note();
    expectOk(await media.trash([id]));
    expectOk(await media.restore([id]));
    await note();
    expect(versions.every((version, i) => i === 0 || version > (versions[i - 1] ?? 0))).toBe(true);
  });

  it("refuses the write when another one lands between its read and its write", async () => {
    let between: (() => Promise<unknown>) | null = null;
    const { media, id, updatedAt } = await seeded((db) => ({
      ...db,
      async updateMany<T extends Document>(
        collection: string,
        filter: Parameters<Persistence["updateMany"]>[1],
        patch: Parameters<Persistence["updateMany"]>[2],
      ) {
        const land = between;
        between = null;
        await land?.();
        return db.updateMany<T>(collection, filter, boundaryCast(patch, "host"));
      },
    }));
    between = async () => expectOk(await media.update(id, { alt: "A lake at dawn" }, "en"));
    const refused = expectErr(
      await media.update(id, { alt: "A pond" }, "en", { expectedUpdatedAt: updatedAt }),
      "CONFLICT",
    );
    expect(refused.details).toMatchObject({ reason: "stale" });
    expect(expectOk(await media.get(id, "en"))?.alt).toBe("A lake at dawn");
  });

  it("keeps both languages and both fields when changes without a version run side by side", async () => {
    const { media, id } = await seeded();
    const changed = await Promise.all([
      media.update(id, { alt: "Ein See" }, "de"),
      media.update(id, { alt: "A lake" }, "en"),
      media.update(id, { title: "See" }, "de"),
      media.update(id, { filename: "see.png" }),
      media.update(id, { description: "Mist over still water" }, "en"),
    ]);
    for (const result of changed) expectOk(result);
    expect(expectOk(await media.get(id, "de"))).toMatchObject({ filename: "see.png", alt: "Ein See", title: "See" });
    expect(expectOk(await media.get(id, "en"))).toMatchObject({ alt: "A lake", description: "Mist over still water" });
  });

  it("answers nothing for an item trashed meanwhile, with a version too", async () => {
    const { media, id, updatedAt } = await seeded();
    expectOk(await media.trash([id]));
    expect(expectOk(await media.update(id, { alt: "A lake" }, "en", { expectedUpdatedAt: updatedAt }))).toBeNull();
  });

  it("takes the creation time as the version of a row stored without one, as reads answer it", async () => {
    const { media, db, id } = await seeded();
    expectOk(await db.updateOne(COLLECTION, id, { updatedAt: null }));
    const read = versionOf(expectOk(await media.get(id)));
    expectErr(await media.update(id, { alt: "A pond" }, "en", { expectedUpdatedAt: read + 1 }), "CONFLICT");
    expect(expectOk(await media.update(id, { alt: "A lake" }, "en", { expectedUpdatedAt: read }))?.alt).toBe("A lake");
  });
});

describe("media/default texts of an imported file", () => {
  it("fills what is empty, leaves equal texts alone and hands back every text the item holds otherwise", async () => {
    const { media, id } = await seeded();
    expectOk(await media.update(id, { alt: "A pond", title: "Lake" }, "en"));
    const written = expectOk(
      await media.importTexts(
        id,
        {
          alt: "A lake at dawn",
          title: "Lake",
          description: "Mist",
          textOrigin: { alt: SUGGESTED, description: SUGGESTED },
        },
        "en",
      ),
    );
    expect(written).toMatchObject({ written: ["description"], kept: ["alt"] });
    expect(written?.item).toMatchObject({
      alt: "A pond",
      title: "Lake",
      description: "Mist",
      textOrigin: { alt: null, title: null, description: SUGGESTED },
    });
  });

  it("writes nothing and keeps the version when every text is there or differs, and empties no text the file leaves out", async () => {
    const { media, id } = await seeded();
    const before = expectOk(await media.update(id, { alt: "A pond", title: "Lake" }, "en"));
    expect(expectOk(await media.importTexts(id, { alt: "A lake", title: null, description: "" }, "en"))).toMatchObject({
      written: [],
      kept: ["alt"],
    });
    expect(versionOf(expectOk(await media.get(id, "en")))).toBe(versionOf(before));
    expect(expectOk(await media.get(id, "en"))).toMatchObject({ alt: "A pond", title: "Lake" });
  });

  it("keeps a text typed between its read and its write", async () => {
    let between: (() => Promise<unknown>) | null = null;
    const { media, id } = await seeded((db) => ({
      ...db,
      async updateMany<T extends Document>(
        collection: string,
        filter: Parameters<Persistence["updateMany"]>[1],
        patch: Parameters<Persistence["updateMany"]>[2],
      ) {
        const land = between;
        between = null;
        await land?.();
        return db.updateMany<T>(collection, filter, boundaryCast(patch, "host"));
      },
    }));
    between = async () => expectOk(await media.update(id, { alt: "A pond" }, "en"));
    expect(expectOk(await media.importTexts(id, { alt: "A lake", title: "Lake" }, "en"))).toMatchObject({
      written: ["title"],
      kept: ["alt"],
      item: { alt: "A pond", title: "Lake" },
    });
  });

  it("answers nothing for an unknown item and refuses a text it would not store", async () => {
    const { media, id } = await seeded();
    expect(expectOk(await media.importTexts("missing", { alt: "A lake" }, "en"))).toBeNull();
    expectErr(await media.importTexts(id, { alt: "a".repeat(2001) }, "en"), "VALIDATION");
  });
});

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakeBlobstore();
  },
});

const lines: TransferReportLine[] = [];

const helpers = defineModule({
  name: "test/helpers",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    job: async (ctx: Context) =>
      ok({ ...ctx, transferJob: { mode: "import" as const, report: (line: TransferReportLine) => lines.push(line) } }),
    after: async (ctx: Context) => ok({ ...ctx, result: { after: ctx.result } }),
  }),
  describe: () => ({
    job: { summary: "a job whose report the test reads", reads: [], writes: ["transferJob"] },
    after: {
      summary: "wraps the result, so a test sees that the run went on",
      reads: ["result"],
      writes: ["result"],
      output: { type: "object" },
    },
  }),
});

const booted: Kestrel[] = [];

afterEach(async () => {
  lines.length = 0;
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(): Promise<{ kestrel: Kestrel; id: string; updatedAt: number }> {
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        { use: "@michaelthielemann/kestrel-media-default", config: { locales: ["de", "en"], defaultLocale: "de" } },
        { use: "./helpers.ts", config: {} },
      ],
      triggers: [],
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-media-default": mediaModule,
      "./helpers.ts": helpers,
    },
    pipelines: [
      definePipeline({ name: "uploadMedia", steps: ["media.upload"] }),
      definePipeline({ name: "getMedia", steps: ["media.get"] }),
      definePipeline({ name: "updateMedia", steps: ["media.update"] }),
      definePipeline({ name: "guardedUpdateMedia", steps: ["media.expectTexts", "media.update"] }),
      definePipeline({ name: "importMediaDetails", steps: ["test.job", "media.importTexts", "test.after"] }),
    ],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  const item = record((await kestrel.run("uploadMedia", { trigger, files: [{ field: "file", ...PNG }] })).result);
  return { kestrel, id: String(item.id), updatedAt: Number(item.updatedAt) };
}

const trigger = { kind: "http" as const, name: "test" };
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");
const change = (id: string, body: Record<string, unknown>, query: Record<string, unknown> = {}) => ({
  trigger,
  params: { id },
  body,
  query,
  payload: { ...query, ...body },
});

describe("media/default text versions through the steps", () => {
  it("media.update compares ?expectedUpdatedAt= and answers 409 stale with the stored version, or 400 for no version", async () => {
    const { kestrel, id, updatedAt } = await boot();
    const theirs = await kestrel.run(
      "updateMedia",
      change(id, { locale: "en", alt: "A lake" }, { expectedUpdatedAt: String(updatedAt) }),
    );
    expect(theirs.status).toBe(200);
    const refused = await kestrel.run(
      "updateMedia",
      change(id, { locale: "en", alt: "A pond" }, { expectedUpdatedAt: String(updatedAt) }),
    );
    expect(refused).toMatchObject({
      status: 409,
      details: { reason: "stale", updatedAt: record(theirs.result).updatedAt },
    });
    for (const expectedUpdatedAt of ["", "soon", "-1", "1.5"])
      expect(
        (await kestrel.run("updateMedia", change(id, { filename: "a.png" }, { expectedUpdatedAt }))).status,
        expectedUpdatedAt,
      ).toBe(400);
    expect((await kestrel.run("updateMedia", change(id, { locale: "en", alt: "A pond" }))).status).toBe(200);
  });

  it("media.expectTexts refuses a request that names a text and no version, and lets a rename, a move and an origin of the file through", async () => {
    const { kestrel, id, updatedAt } = await boot();
    for (const body of [
      { alt: "A pond" },
      { title: null },
      { description: "" },
      { filename: "b.png", alt: "A pond" },
    ]) {
      const refused = await kestrel.run("guardedUpdateMedia", change(id, { locale: "en", ...body }));
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(refused.error).toContain("without expectedUpdatedAt");
    }
    expect(
      record(
        (await kestrel.run("getMedia", { trigger, params: { id }, query: { locale: "en" }, payload: { locale: "en" } }))
          .result,
      ),
    ).toMatchObject({ filename: "lake.png", alt: null });
    for (const body of [{ filename: "b.png" }, { folder: "trips" }, { provenance: { origin: "human" } }])
      expect((await kestrel.run("guardedUpdateMedia", change(id, body))).status, JSON.stringify(body)).toBe(200);
    expect(
      (await kestrel.run("guardedUpdateMedia", change(id, { alt: "A pond" }, { expectedUpdatedAt: String(updatedAt) })))
        .status,
    ).toBe(409);
  });

  it("media.importTexts reports each text of the file it did not write with the one the item keeps and ends the run when it wrote none", async () => {
    const { kestrel, id } = await boot();
    const filled = await kestrel.run("importMediaDetails", change(id, { locale: "en", alt: "A lake" }));
    expect(record(record(filled.result).after)).toMatchObject({ id, alt: "A lake" });
    expect(lines).toEqual([]);
    expect((await kestrel.run("importMediaDetails", change(id, { locale: "en", alt: "A lake" }))).result).toEqual({});
    expect(lines).toEqual([
      { reason: "text-kept", document: id, locale: "en", field: "alt", value: "A lake", written: "A lake" },
    ]);
    lines.length = 0;
    const kept = await kestrel.run("importMediaDetails", change(id, { locale: "en", alt: "A pond" }));
    expect(kept).toMatchObject({ status: 200, result: {} });
    expect(lines).toEqual([
      { reason: "text-kept", document: id, locale: "en", field: "alt", value: "A pond", written: "A lake" },
    ]);
    expect((await kestrel.run("importMediaDetails", change("missing", { locale: "en", alt: "A lake" }))).status).toBe(
      404,
    );
  });
});
