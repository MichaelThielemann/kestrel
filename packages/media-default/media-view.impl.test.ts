import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { mediaViewContractTests } from "@michaelthielemann/kestrel-contracts/media-view.contract.test";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context, type Step } from "@michaelthielemann/kestrel/context";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { observeReads } from "@michaelthielemann/kestrel/reads";
import { err, ok } from "@michaelthielemann/kestrel/result";
import module from "./module.ts";
import { COLLECTION, createMediaDefault, keyFor, type Config, type Media } from "./impl.ts";

function memoryBlobs(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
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
    async move() {
      throw new Error("n/a");
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
}

const quiet: Logger = { step() {}, info() {}, error() {} };
const CONFIG: Config = {
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 100_000,
  locales: ["en", "de"],
  prefix: "media/",
  publicPath: "/media",
  uploadStaleAfterMs: 900000,
  unstrippableImages: "store",
  anonymousList: "ids",
};
const FILE = { filename: "Notes to read.pdf", contentType: "application/pdf", data: new Uint8Array([1, 2, 3]) };

const STORES: Array<[string, () => Persistence]> = [
  ["the fake persistence", () => createFakePersistence()],
  ["persistence-sqlite", () => createPersistenceSqlite({ file: ":memory:" })],
];

for (const [label, makeStore] of STORES) {
  describe(`media/default on ${label}`, () => {
    mediaViewContractTests(async () => {
      const blobs = memoryBlobs();
      const db = makeStore();
      const media = await createMediaDefault(CONFIG, blobs, db, quiet);
      return {
        view: media,
        locales: ["en", "de"],
        reopen: () => createMediaDefault(CONFIG, blobs, db, quiet),
        seed: {
          add: async ({ provenance, ...file }) => expectOk(await media.upload(file, "", provenance)).item.id,
          async describe(id, locale, { origin, ...texts }) {
            const textOrigin =
              origin === undefined
                ? {}
                : { textOrigin: Object.fromEntries(Object.keys(texts).map((field) => [field, origin])) };
            expect(expectOk(await media.update(id, { ...texts, ...textOrigin }, locale))).not.toBeNull();
          },
          async pending({ filename, contentType, data }) {
            const id = `pending-${filename}`;
            expectOk(
              await db.createOne<Document>(COLLECTION, {
                id,
                filename,
                folder: "",
                location: keyFor("", filename),
                contentType,
                size: data.byteLength,
                key: `media/${id}/${filename}`,
                checksum: null,
                status: "uploading",
                createdAt: 1,
                updatedAt: 1,
                provenance: { origin: "unknown" },
                width: null,
                height: null,
                alt: {},
                title: {},
                description: {},
                svgSanitized: false,
              }),
            );
            return id;
          },
          async trash(id) {
            expect(expectOk(await media.trash([id])).ids).toEqual([id]);
          },
          async restore(id) {
            expect(expectOk(await media.restore([id])).ids).toEqual([id]);
          },
          async removing(id) {
            expectOk(await db.updateOne(COLLECTION, id, { status: "removing" }));
          },
          async remove(id) {
            expectOk(await media.remove(id));
          },
        },
      };
    });
  });
}

async function opened(
  config: Partial<Config> = {},
): Promise<{ media: Media; db: ReturnType<typeof createFakePersistence> }> {
  const db = createFakePersistence();
  return { media: await createMediaDefault({ ...CONFIG, ...config }, memoryBlobs(), db, quiet), db };
}

async function answeredByStep(media: Media, id: string, locale: string): Promise<Record<string, unknown>> {
  const get = boundaryCast<Step>(module.steps?.(media).get, "host");
  const ctx: Context = createContext({ trigger: { kind: "http", name: "GET /media/:id" }, params: { id, locale } });
  return boundaryCast<Record<string, unknown>>(expectOk(await get(ctx)).result, "host");
}

describe("media/default: what visitors see of a file", () => {
  it("is what media.get answers, member by member, without the tool, the model and the time behind a file or a text, and holds no key, checksum, status, folder or time", async () => {
    const { media } = await opened();
    const id = expectOk(
      await media.upload(FILE, "internal", { origin: "ai", tool: "painter", model: "painter-2", at: 5 }),
    ).item.id;
    expectOk(
      await media.update(
        id,
        { alt: "Ein See", textOrigin: { alt: { kind: "ai", tool: "captions", model: "captions-1" } } },
        "de",
      ),
    );
    for (const locale of ["en", "de"]) {
      const view = expectOk(await media.viewsOf([id], { locale }))[0];
      expect(Object.keys(view ?? {}).sort()).toEqual([
        "alt",
        "description",
        "id",
        "path",
        "provenance",
        "textOrigin",
        "title",
      ]);
      expect(view?.provenance).toEqual({ origin: "ai" });
      expect(view?.textOrigin).toEqual({
        alt: locale === "de" ? { kind: "ai" } : null,
        title: null,
        description: null,
      });
      expect(await answeredByStep(media, id, locale)).toMatchObject({ ...view });
    }
  });

  it("has the path of the public URL below publicPath", async () => {
    const { media } = await opened({ publicPath: "/files/media" });
    const id = expectOk(await media.upload(FILE)).item.id;
    const { path } = await answeredByStep(media, id, "en");
    expect(path).toMatch(new RegExp(`^/files/media/${id}/`));
    expect(expectOk(await media.viewsOf([id]))[0]?.path).toBe(path);
  });

  it("notes a document read per id asked, once each", async () => {
    const { media } = await opened();
    const id = expectOk(await media.upload(FILE)).item.id;
    const { reads } = await observeReads(() => media.viewsOf([id, "gone", id]));
    expect(reads).toEqual([id, "gone"].map((read) => ({ kind: "document", type: "media", id: read })));
  });

  it("answers TRANSIENT when the store does", async () => {
    const { media, db } = await opened();
    db.findMany = async () => err(failure("TRANSIENT", "the store is locked"));
    expectErr(await media.viewsOf(["a"]), "TRANSIENT");
  });
});
