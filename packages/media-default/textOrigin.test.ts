import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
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
};
const PNG = { filename: "lake.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]) };
const SUGGESTED = { kind: "ai", tool: "Caption helper", model: "vision-small-2" } as const;
const EDITED = { kind: "mixed", tool: "Caption helper", model: "vision-small-2" } as const;
const NONE = { alt: null, title: null, description: null };

async function seeded() {
  const db = createFakePersistence();
  const media = await createMediaDefault(CONFIG, createFakeBlobstore(), db, quiet, () => 7);
  const item = expectOk(await media.upload(PNG)).item;
  return { media, db, id: item.id };
}

describe("media/default text origins", () => {
  it("records the origin sent with a text per field and locale and returns it wherever the texts are read", async () => {
    const { media, id } = await seeded();
    const updated = expectOk(
      await media.update(
        id,
        {
          alt: "A lake at dawn",
          description: "Mist over still water",
          textOrigin: { alt: SUGGESTED, description: EDITED },
        },
        "en",
      ),
    );
    expect(updated?.textOrigin).toEqual({ alt: SUGGESTED, title: null, description: EDITED });
    expect(expectOk(await media.get(id, "en"))?.textOrigin).toEqual({
      alt: SUGGESTED,
      title: null,
      description: EDITED,
    });
    expect(expectOk(await media.get(id, "de"))?.textOrigin).toEqual(NONE);
    expect(expectOk(await media.list({ locale: "en" })).items[0]?.textOrigin).toEqual({
      alt: SUGGESTED,
      title: null,
      description: EDITED,
    });
    expect(expectOk(await media.byIds([id], "en"))[0]?.textOrigin.alt).toEqual(SUGGESTED);
    const item = expectOk(await media.get(id, "en"));
    if (item === null) throw new Error("the item is missing");
    expect(media.toPublicItem(item)).toMatchObject({
      alt: "A lake at dawn",
      textOrigin: { alt: SUGGESTED, title: null, description: EDITED },
    });
  });

  it("keeps an origin through the trash and a restore", async () => {
    const { media, id } = await seeded();
    expectOk(await media.update(id, { alt: "A lake at dawn", textOrigin: { alt: SUGGESTED } }, "en"));
    expectOk(await media.trash([id]));
    expect(expectOk(await media.listTrash({ locale: "en" })).items[0]?.textOrigin.alt).toEqual(SUGGESTED);
    expectOk(await media.restore([id]));
    expect(expectOk(await media.get(id, "en"))?.textOrigin.alt).toEqual(SUGGESTED);
  });

  it("clears the stored origin of a text changed without one, in that locale only, and keeps it on other changes", async () => {
    const { media, id } = await seeded();
    expectOk(
      await media.update(
        id,
        { alt: "Ein See im Morgengrauen", title: "See", textOrigin: { alt: SUGGESTED, title: SUGGESTED } },
        "de",
      ),
    );
    expectOk(await media.update(id, { alt: "A lake at dawn", textOrigin: { alt: SUGGESTED } }, "en"));
    expectOk(await media.update(id, { filename: "renamed.png", provenance: "human" }, "de"));
    expect(expectOk(await media.get(id, "de"))?.textOrigin).toEqual({
      alt: SUGGESTED,
      title: SUGGESTED,
      description: null,
    });

    expectOk(await media.update(id, { alt: "Ein stiller See" }, "de"));
    expect(expectOk(await media.get(id, "de"))?.textOrigin).toEqual({ alt: null, title: SUGGESTED, description: null });
    expect(expectOk(await media.get(id, "en"))?.textOrigin.alt).toEqual(SUGGESTED);

    expectOk(await media.update(id, { title: null }, "de"));
    expect(expectOk(await media.get(id, "de"))?.textOrigin).toEqual(NONE);

    expectOk(await media.update(id, { alt: "A still lake", textOrigin: { alt: null } }, "en"));
    expect(expectOk(await media.get(id, "en"))?.textOrigin).toEqual(NONE);
  });

  it("refuses an origin of the wrong shape and stores nothing of the change", async () => {
    const { media, db, id } = await seeded();
    const refused: unknown[] = [
      "ai",
      [SUGGESTED],
      { caption: SUGGESTED },
      { alt: "ai" },
      { alt: { ...SUGGESTED, kind: "human" } },
      { alt: { ...SUGGESTED, kind: "unknown" } },
      { alt: { kind: "ai", tool: "Caption helper" } },
      { alt: { ...SUGGESTED, model: "" } },
      { alt: { ...SUGGESTED, tool: "   " } },
      { alt: { ...SUGGESTED, tool: "x".repeat(201) } },
      { alt: { ...SUGGESTED, model: 2 } },
      { alt: { ...SUGGESTED, at: 1 } },
    ];
    for (const textOrigin of refused) {
      const refusal = await media.update(id, { alt: "A lake", textOrigin }, "en");
      expect(refusal.ok ? null : refusal.error.code, JSON.stringify(textOrigin)).toBe("VALIDATION");
    }
    expect(
      expectOk(
        await media.update(id, { alt: "A lake", textOrigin: { alt: { ...SUGGESTED, tool: "x".repeat(200) } } }, "en"),
      )?.textOrigin.alt?.tool,
    ).toHaveLength(200);
    expectOk(await media.update(id, { alt: null }, "en"));

    for (const patch of [
      { textOrigin: { alt: SUGGESTED } },
      { title: "A title", textOrigin: { alt: SUGGESTED } },
      { alt: null, textOrigin: { alt: SUGGESTED } },
      { alt: "", textOrigin: { alt: SUGGESTED } },
    ]) {
      expect(expectErr(await media.update(id, patch, "en"), "VALIDATION").message).toContain(
        "textOrigin.alt needs a new alt text",
      );
    }
    const row = expectOk(await db.findOne<Document>(COLLECTION, { id }));
    expect(row?.alt).toEqual({});
    expect(row?.title).toEqual({});
    expect(expectOk(await media.get(id, "en"))?.textOrigin).toEqual(NONE);
  });

  it("keeps the tool and the model as they were sent, line breaks and control characters too, without the two characters no text holds", async () => {
    const { media, id } = await seeded();
    const sent = { kind: "ai", tool: " two\nlines\u0007 ", model: "a\u0000b\udc00\u001b" };
    expect(expectOk(await media.update(id, { alt: "A lake\u0000", textOrigin: { alt: sent } }, "en"))).toMatchObject({
      alt: "A lake",
      textOrigin: { alt: { kind: "ai", tool: sent.tool, model: "ab\u001b" } },
    });
    expect(expectOk(await media.get(id, "en"))?.textOrigin.alt).toEqual({
      kind: "ai",
      tool: sent.tool,
      model: "ab\u001b",
    });
  });

  it("stores the fingerprint of the text with its origin and never answers it", async () => {
    const { media, db, id } = await seeded();
    const updated = expectOk(await media.update(id, { alt: "A lake at dawn", textOrigin: { alt: SUGGESTED } }, "en"));
    const row = expectOk(await db.findOne<Document>(COLLECTION, { id }));
    expect(row?.textOrigin).toEqual({
      alt: { en: { ...SUGGESTED, textSha256: createHash("sha256").update("A lake at dawn").digest("hex") } },
    });
    expect(JSON.stringify(updated)).not.toContain("textSha256");
    expect(JSON.stringify(expectOk(await media.list({ locale: "en" })))).not.toContain("textSha256");
  });

  it("reads an origin as none once its text changed underneath it, as a release that keeps no origins writes it", async () => {
    const { media, db, id } = await seeded();
    expectOk(
      await media.update(
        id,
        { alt: "A lake at dawn", title: "Lake", textOrigin: { alt: SUGGESTED, title: SUGGESTED } },
        "en",
      ),
    );
    expectOk(await db.updateOne(COLLECTION, id, { alt: { en: "A lake at noon" } }));
    expect(expectOk(await media.get(id, "en"))?.textOrigin).toEqual({ alt: null, title: SUGGESTED, description: null });
    expectOk(await db.updateOne(COLLECTION, id, { title: {} }));
    expect(expectOk(await media.get(id, "en"))?.textOrigin).toEqual(NONE);
  });

  it("does not bring back an origin a concurrent text change cleared", async () => {
    const db = createFakePersistence();
    let hold: { reached: () => void; release: Promise<void> } | null = null;
    const pausing: Persistence = {
      ...db,
      async findOne<T extends Document>(collection: string, filter: Parameters<Persistence["findOne"]>[1]) {
        const found = await db.findOne<T>(collection, filter);
        const paused = hold;
        if (paused !== null) {
          hold = null;
          paused.reached();
          await paused.release;
        }
        return found;
      },
    };
    const first = await createMediaDefault(CONFIG, createFakeBlobstore(), db, quiet, () => 7);
    const second = await createMediaDefault(CONFIG, createFakeBlobstore(), pausing, quiet, () => 7);
    const id = expectOk(await first.upload(PNG)).item.id;
    expectOk(await first.update(id, { alt: "A lake at dawn", textOrigin: { alt: SUGGESTED } }, "en"));

    let release = (): void => {};
    const reached = new Promise<void>((resolve) => {
      hold = { reached: resolve, release: new Promise<void>((done) => (release = done)) };
    });
    const titled = second.update(id, { title: "Lake" }, "en");
    await reached;
    expectOk(await first.update(id, { alt: "A lake at noon" }, "en"));
    release();
    expectOk(await titled);

    const row = expectOk(await db.findOne<Document>(COLLECTION, { id }));
    expect(row?.textOrigin).toEqual({ alt: {}, title: {} });
    expect(expectOk(await first.get(id, "en"))).toMatchObject({
      alt: "A lake at noon",
      title: "Lake",
      textOrigin: NONE,
    });
  });

  it("reads a row stored without origins as no origin for any text", async () => {
    const { media, db, id } = await seeded();
    expectOk(await db.updateOne(COLLECTION, id, { alt: { en: "A lake" }, textOrigin: null }));
    expect(expectOk(await media.get(id, "en"))).toMatchObject({ alt: "A lake", textOrigin: NONE });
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

const helpers = defineModule({
  name: "test/helpers",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    as: async (ctx: Context) => {
      const role = ctx.headers["x-role"];
      return ok(role === undefined ? ctx : { ...ctx, identity: { id: `user-${role}`, claims: { roles: [role] } } });
    },
  }),
  describe: () => ({
    as: {
      summary: "the caller holding the role the x-role header names, anonymous without it",
      reads: [],
      writes: ["identity?"],
    },
  }),
});

const booted: Kestrel[] = [];

afterEach(async () => {
  for (const kestrel of booted.splice(0)) await kestrel.stop();
});

async function boot(): Promise<Kestrel> {
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        { use: "@michaelthielemann/kestrel-media-default", config: { locales: ["de", "en"], defaultLocale: "de" } },
        {
          use: "@michaelthielemann/kestrel-authz-roles",
          config: {
            roles: { admin: ["media.*"], reviewer: ["media.read", "media.list"] },
            anonymousFields: { media: ["id", "path", "alt", "textOrigin.alt"] },
            fields: { reviewer: { media: ["description"] } },
          },
        },
        { use: "./helpers.ts", config: {} },
      ],
      triggers: [],
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-media-default": mediaModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "./helpers.ts": helpers,
    },
    pipelines: [
      definePipeline({ name: "uploadMedia", steps: ["test.as", "authz.require:media.write", "media.upload"] }),
      definePipeline({
        name: "updateMedia",
        steps: ["test.as", "authz.keepFields:media", "media.update", "authz.fields:media?shape=item"],
      }),
      definePipeline({ name: "getMedia", steps: ["test.as", "media.get", "authz.fields:media?shape=item"] }),
      definePipeline({ name: "listMedia", steps: ["test.as", "media.list", "authz.fields:media?shape=list"] }),
    ],
    logger: silentLogger,
  });
  booted.push(kestrel);
  await kestrel.start();
  return kestrel;
}

const trigger = { kind: "http" as const, name: "test" };
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

describe("media/default text origins through the steps and field grants", () => {
  it("takes the origin with a text change and cuts it from each answer as the field grants say", async () => {
    const kestrel = await boot();
    const admin = { "x-role": "admin" };
    const uploaded = await kestrel.run("uploadMedia", { trigger, headers: admin, files: [{ field: "file", ...PNG }] });
    const id = String(record(uploaded.result).id);
    expect(record(uploaded.result).textOrigin).toEqual(NONE);
    const body = {
      locale: "en",
      alt: "A lake at dawn",
      description: "Mist over still water",
      textOrigin: { alt: SUGGESTED, description: EDITED },
    };
    const updated = await kestrel.run("updateMedia", { trigger, headers: admin, params: { id }, body, payload: body });
    expect(updated.status).toBe(200);
    expect(record(updated.result).textOrigin).toEqual({ alt: SUGGESTED, title: null, description: EDITED });

    const read = async (headers: Record<string, string>) =>
      record(
        (
          await kestrel.run("getMedia", {
            trigger,
            headers,
            params: { id },
            query: { locale: "en" },
            payload: { locale: "en" },
          })
        ).result,
      );
    expect(await read(admin)).toMatchObject({
      alt: "A lake at dawn",
      description: "Mist over still water",
      textOrigin: { alt: SUGGESTED, title: null, description: EDITED },
    });
    expect(await read({ "x-role": "reviewer" })).toEqual({
      id,
      path: `/media/${id}/lake.png`,
      alt: "A lake at dawn",
      description: "Mist over still water",
      textOrigin: { alt: SUGGESTED },
    });
    expect(await read({})).toEqual({
      id,
      path: `/media/${id}/lake.png`,
      alt: "A lake at dawn",
      textOrigin: { alt: SUGGESTED },
    });

    const listed = record(
      (
        await kestrel.run("listMedia", {
          trigger,
          query: { ids: id, locale: "en" },
          payload: { ids: id, locale: "en" },
        })
      ).result,
    );
    expect(listed.items).toEqual([
      { id, path: `/media/${id}/lake.png`, alt: "A lake at dawn", textOrigin: { alt: SUGGESTED } },
    ]);

    const refused = { locale: "en", alt: "A lake", textOrigin: { alt: { ...SUGGESTED, kind: "human" } } };
    expect(
      (await kestrel.run("updateMedia", { trigger, headers: admin, params: { id }, body: refused, payload: refused }))
        .status,
    ).toBe(400);
  });

  it("refuses a search of the texts to a role whose grant withholds one of them, with the reason and the field, and still searches the file name", async () => {
    const kestrel = await boot();
    const admin = { "x-role": "admin" };
    await kestrel.run("uploadMedia", { trigger, headers: admin, files: [{ field: "file", ...PNG }] });
    const reviewer = { "x-role": "reviewer" };
    const search = (headers: Record<string, string>, query: Record<string, string>) =>
      kestrel.run("listMedia", {
        trigger,
        headers,
        query,
        payload: { ...query, ...(query.texts === undefined ? {} : { texts: true }) },
      });

    const refused = await search(reviewer, { q: "lake", texts: "true", locale: "en" });
    expect(refused).toMatchObject({ status: 400, code: "VALIDATION" });
    expect(refused.details).toMatchObject({ reason: "unreadable-field" });
    expect(typeof refused.details?.field).toBe("string");

    expect((await search(reviewer, { q: "lake", locale: "en" })).status).toBe(200);
    expect((await search(admin, { q: "lake", texts: "true", locale: "en" })).status).toBe(200);
  });
});
