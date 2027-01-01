import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err } from "@michaelthielemann/kestrel/result";
import { createMediaDefault, type Config, type MediaItem } from "./impl.ts";

const CONFIG: Config = {
  allowedTypes: ["*"],
  deniedTypes: [],
  maxBytes: 1000,
  locales: [],
  prefix: "media/",
  publicPath: "/media",
  publicCopy: { prefix: "site/" },
  uploadStaleAfterMs: 1000,
  anonymousList: "ids",
  replaceOriginals: true,
};
const ID = "00000000-0000-4000-8000-000000000001";
const ORIGINAL = `media/${ID}/statute.pdf`;
const COPY = `site/media/${ID}/statute.pdf`;
const pdf = (text: string) => ({
  filename: "statute.pdf",
  contentType: "application/pdf",
  data: new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF`),
});
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const busy = failure("TRANSIENT", "database busy");
const down = failure("TRANSIENT", "the store is down");

async function world(overrides: Partial<Config> = {}) {
  const errors: Array<{ message: string; fields: Record<string, unknown> | undefined }> = [];
  const logger: Logger = { ...silentLogger, error: (message, fields) => void errors.push({ message, fields }) };
  const blobs = createFakeBlobstore();
  const db = createFakePersistence();
  const clock = { at: 10_000 };
  const media = await createMediaDefault({ ...CONFIG, ...overrides }, blobs, db, logger, () => clock.at);
  expectOk(await media.uploadWithId(ID, pdf("old"), "docs"));
  const text = async (key: string) => {
    const data = expectOk(await blobs.get(key));
    return data === null ? null : new TextDecoder().decode(data).split("\n")[1];
  };
  const state = async () => {
    const row = expectOk(await db.findOne<MediaItem>("media_items", { id: ID }));
    return {
      original: await text(ORIGINAL),
      copy: await text(COPY),
      recorded: row?.checksum === sha(pdf("old").data) ? "old" : row?.checksum === sha(pdf("new").data) ? "new" : null,
      claim: row?.replaceClaim ?? null,
    };
  };
  return { media, blobs, db, clock, errors, state };
}
type World = Awaited<ReturnType<typeof world>>;

function unreadableClaim({ db }: World, started: () => boolean, times: number): { failed: number } {
  const seen = { failed: 0 };
  const find = db.findOne.bind(db);
  db.findOne = async (collection, filter) => {
    if (!started() || !("replaceClaim" in filter) || seen.failed >= times) return find(collection, filter);
    seen.failed += 1;
    return err(busy);
  };
  return seen;
}

function afterOriginal({ blobs }: World, act: () => Promise<unknown>): void {
  const put = blobs.put.bind(blobs);
  let done = false;
  blobs.put = async (key, ...rest) => {
    const result = await put(key, ...rest);
    if (!done && key === ORIGINAL) {
      done = true;
      await act();
    }
    return result;
  };
}

const SETTLED_OLD = { original: "old", copy: "old", recorded: "old", claim: null };

describe("media/default replace: a claim that cannot be read", () => {
  for (const times of [1, 3, 10])
    it(`puts the earlier file back and answers the failed read, with ${times} failed reads after the original was written`, async () => {
      const w = await world();
      let written = false;
      afterOriginal(w, async () => void (written = true));
      const seen = unreadableClaim(w, () => written, times);
      expect(expectErr(await w.media.replace(ID, pdf("new")), "TRANSIENT")).toEqual(busy);
      expect(seen.failed).toBeGreaterThan(0);
      expect(await w.state()).toEqual(SETTLED_OLD);
    });

  it("puts the earlier file back when the new one could not be recorded and the claim could not be read after that", async () => {
    const w = await world({ publicCopy: undefined });
    const updateMany = w.db.updateMany.bind(w.db);
    let refused = false;
    w.db.updateMany = async (collection, filter, patch) => {
      if (refused || !("checksum" in patch)) return updateMany(collection, filter, patch);
      refused = true;
      return err(busy);
    };
    const seen = unreadableClaim(w, () => refused, 1);
    expectErr(await w.media.replace(ID, pdf("new")), "TRANSIENT");
    expect(seen.failed).toBe(1);
    expect(await w.state()).toEqual({ ...SETTLED_OLD, copy: null });
  });

  it("leaves the file and a mark in the row, and logs it, when the claim lapsed before it could be read", async () => {
    const w = await world();
    let written = false;
    afterOriginal(w, async () => {
      written = true;
      w.clock.at += CONFIG.uploadStaleAfterMs;
    });
    unreadableClaim(w, () => written, Infinity);
    expectErr(await w.media.replace(ID, pdf("new")), "TRANSIENT");
    expect(await w.state()).toMatchObject({ original: "new", recorded: "old", claim: expect.any(String) as unknown });
    expect(w.errors[0]).toMatchObject({
      message: expect.stringContaining("was not restored") as unknown,
      fields: { key: ORIGINAL, error: "database busy", hint: "replace the file of the item again" },
    });
  });
});

describe("media/default replace: an item that leaves the library meanwhile", () => {
  it("names the trash as the cause and keeps the earlier file in it", async () => {
    const w = await world();
    afterOriginal(w, () => w.media.trash([ID]));
    expect(expectErr(await w.media.replace(ID, pdf("new")), "CONFLICT")).toMatchObject({
      message: expect.stringContaining("was moved to the trash") as unknown,
      details: { reason: "trashed" },
    });
    expect(await w.state()).toEqual({ ...SETTLED_OLD, copy: null });
  });

  it("names the delete as the cause and leaves no file", async () => {
    const w = await world();
    afterOriginal(w, () => w.media.remove(ID));
    expect(expectErr(await w.media.replace(ID, pdf("new")), "CONFLICT")).toMatchObject({
      message: expect.stringContaining("was deleted") as unknown,
      details: { reason: "deleted" },
    });
    expect(await w.state()).toEqual({ original: null, copy: null, recorded: null, claim: null });
  });
});

describe("media/default replace: a write that lands after the item has another file", () => {
  const late = async (meanwhile: (w: World) => Promise<unknown>, { readFor = 0 } = {}) => {
    const w = await world();
    const { put, get } = { put: w.blobs.put.bind(w.blobs), get: w.blobs.get.bind(w.blobs) };
    w.blobs.get = async (key) => {
      w.blobs.get = get;
      w.clock.at += readFor;
      return get(key);
    };
    w.blobs.put = async (key, ...rest) => {
      w.blobs.put = put;
      await meanwhile(w);
      return put(key, ...rest);
    };
    expectErr(await w.media.replace(ID, pdf("new")), "CONFLICT");
    expect(await w.state()).toMatchObject({ original: "new", recorded: "old" });
    return w.errors;
  };

  it("is logged as one that began before the delete when the item was deleted and imported again", async () => {
    const errors = await late(async ({ media, clock }) => {
      clock.at += 11;
      expectOk(await media.remove(ID));
      expectOk(await media.uploadWithId(ID, pdf("old"), "docs"));
    });
    expect(errors).toEqual([
      {
        message: `media/default: a call that began before ${ID} was deleted and stored again overwrote or removed the file recorded for it`,
        fields: { id: ID, key: ORIGINAL, hint: "replace the file of the item again" },
      },
    ]);
  });

  it("is logged as one whose claim ran out when another replacement took over, from half of uploadStaleAfterMs on", async () => {
    const errors = await late(
      async ({ media, clock }) => {
        clock.at += CONFIG.uploadStaleAfterMs / 2 + 1;
        expectOk(await media.replace(ID, { ...pdf("old"), data: pdf("two").data }));
        expectOk(await media.replace(ID, pdf("old")));
      },
      { readFor: CONFIG.uploadStaleAfterMs / 2 - 1 },
    );
    expect(errors).toEqual([
      {
        message: `media/default: a call whose claim on ${ID} had run out overwrote or removed the file recorded for it`,
        fields: {
          id: ID,
          key: ORIGINAL,
          hint: "replace the file of the item again; if the blob store is slow, raise uploadStaleAfterMs, since a claim can run out after half of it",
        },
      },
    ]);
  });
});

describe("media/default replace: a store that fails", () => {
  it("leaves a mark in the row when the earlier file cannot be put back", async () => {
    const w = await world();
    const put = w.blobs.put.bind(w.blobs);
    let puts = 0;
    w.blobs.put = async (key, ...rest) => ((puts += 1) === 1 ? put(key, ...rest) : err(down));
    expectErr(await w.media.replace(ID, pdf("new")), "TRANSIENT");
    w.blobs.put = put;
    expect(await w.state()).toMatchObject({ original: "new", recorded: "old", claim: expect.any(String) as unknown });
    expect(w.errors[0]).toMatchObject({ message: expect.stringContaining("could not restore") as unknown });
  });

  it("answers the replacement as done and logs the hint when only the check of the public copy fails afterwards", async () => {
    const w = await world();
    const get = w.blobs.get.bind(w.blobs);
    w.blobs.get = async (key) => (key === COPY ? err(down) : get(key));
    expect(expectOk(await w.media.replace(ID, pdf("new")))?.replaced).toBe(true);
    w.blobs.get = get;
    expect(await w.state()).toEqual({ original: "new", copy: "new", recorded: "new", claim: null });
    expect(w.errors).toMatchObject([{ fields: { hint: expect.stringContaining("media.syncPublic") as unknown } }]);
  });
});

describe("media/default syncPublic: a public copy of the same size with other bytes", () => {
  const withOtherCopy = async (overrides: Partial<Config> = {}) => {
    const w = await world(overrides);
    expectOk(await w.blobs.put(COPY, pdf("two").data, { contentType: "application/pdf" }));
    return w;
  };

  it("is written again with replaceOriginals", async () => {
    const w = await withOtherCopy();
    expect(expectOk(await w.media.syncPublic())).toEqual({ written: 1, removed: 0, missing: 0 });
    expect(await w.state()).toEqual(SETTLED_OLD);
  });

  it("is not read without it, since an original then never changes", async () => {
    const w = await withOtherCopy({ replaceOriginals: false });
    let reads = 0;
    const get = w.blobs.get.bind(w.blobs);
    w.blobs.get = async (key) => {
      reads += 1;
      return get(key);
    };
    expect(expectOk(await w.media.syncPublic())).toEqual({ written: 0, removed: 0, missing: 0 });
    expect(reads).toBe(0);
  });
});

describe("media/default remove: a delete another call has under way", () => {
  it("is refused until the first is done, so a file imported under the id afterwards stays", async () => {
    const w = await world();
    const remove = w.blobs.remove.bind(w.blobs);
    let second: Awaited<ReturnType<typeof w.media.remove>> | undefined;
    w.blobs.remove = async (key) => {
      w.blobs.remove = remove;
      second = await w.media.remove(ID);
      return remove(key);
    };
    expectOk(await w.media.remove(ID));
    expect(second).toMatchObject({
      ok: false,
      error: { code: "TRANSIENT", details: { reason: "delete-in-progress" } },
    });
    expectOk(await w.media.uploadWithId(ID, pdf("new"), "docs"));
    expect(await w.state()).toEqual({ original: "new", copy: "new", recorded: "new", claim: null });
  });

  for (const [name, call] of Object.entries({
    "an update of the item": ({ media }: World) => media.update(ID, { filename: "renamed.pdf" }),
    "the new name of its folder": ({ media }: World) => media.renameFolder("docs", "elsewhere"),
    "the delete of its folder": ({ media }: World) => media.removeFolder("docs"),
  }))
    it(`refuses ${name} until the first is done`, async () => {
      const w = await world();
      const remove = w.blobs.remove.bind(w.blobs);
      let during: unknown;
      w.blobs.remove = async (key) => {
        w.blobs.remove = remove;
        during = await call(w);
        return remove(key);
      };
      expectOk(await w.media.remove(ID));
      expect(during).toMatchObject({
        ok: false,
        error: { code: "TRANSIENT", details: { reason: "delete-in-progress" } },
      });
      expect(await call(w)).toMatchObject({ ok: true });
      expect(expectOk(await w.blobs.list(""))).toEqual([]);
    });

  it("is listed under failed by media.purge, which deletes the other items", async () => {
    const w = await world();
    const other = "00000000-0000-4000-8000-000000000002";
    expectOk(await w.media.uploadWithId(other, pdf("two"), "elsewhere"));
    expectOk(await w.media.trash([ID, other]));
    const remove = w.blobs.remove.bind(w.blobs);
    let during: Awaited<ReturnType<typeof w.media.purge>> | undefined;
    w.blobs.remove = async (key) => {
      w.blobs.remove = remove;
      during = await w.media.purge([ID, other]);
      return remove(key);
    };
    expectOk(await w.media.purge([ID]));
    expect(during).toMatchObject({
      ok: true,
      value: { ids: [other], failed: [{ id: ID, reason: "delete-in-progress" }] },
    });
  });

  it("refuses an import under the id meanwhile and takes it afterwards", async () => {
    const w = await world();
    const remove = w.blobs.remove.bind(w.blobs);
    let during: Awaited<ReturnType<typeof w.media.uploadWithId>> | undefined;
    w.blobs.remove = async (key) => {
      w.blobs.remove = remove;
      during = await w.media.uploadWithId(ID, pdf("new"), "docs");
      return remove(key);
    };
    expectOk(await w.media.remove(ID));
    expect(during).toMatchObject({
      ok: false,
      error: { code: "TRANSIENT", details: { reason: "delete-in-progress" } },
    });
    expect(expectOk(await w.media.uploadWithId(ID, pdf("new"), "docs")).created).toBe(true);
  });
});
