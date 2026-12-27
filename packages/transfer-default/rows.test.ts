import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import { storageFailure } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { storedIdOf, storedKeys, uniqueMatches } from "./rows.ts";

const answering = (error: KestrelError): MediaFiles =>
  boundaryCast<MediaFiles>({ file: async () => err(error) }, "host");

describe("storedKeys", () => {
  it.each([
    ["for good", "EACCES", false],
    ["for now", "EBUSY", true],
  ])(
    "answers the failure of a store that cannot be read %s, instead of reporting the file as missing",
    async (_when, code, retryable) => {
      const refused = storageFailure("store: could not read the file", Object.assign(new Error("refused"), { code }));
      expect(refused.retryable).toBe(retryable);
      expect(expectErr(await storedKeys({ media: answering(refused) }, ["media:a"]), "TRANSIENT")).toBe(refused);
    },
  );

  it("reports a file as missing when the failure is about that file", async () => {
    expect(expectOk(await storedKeys({ media: answering(failure("NOT_FOUND", "gone")) }, ["media:a"]))).toEqual(
      new Set(),
    );
  });
});

describe("storedIdOf", () => {
  const medium = { area: "media" as const, collection: null, locale: null, targetId: "a", data: {} };
  const page = { area: "content" as const, collection: "pages", locale: "de", targetId: "a", data: {} };
  const model = {
    locales: ["de"],
    defaultLocale: "de",
    types: { pages: { kind: "multi", fields: { title: "text" } } },
  };
  const reading = (error: KestrelError): Content =>
    boundaryCast<Content>({ model: () => model, get: async () => err(error) }, "host");

  it("names the medium that is stored under the id of a refused one", async () => {
    const media = boundaryCast<MediaFiles>({ file: async (id: string) => ok(id === "a" ? { id } : null) }, "host");
    expect(expectOk(await storedIdOf({ media }, medium, 400))).toBe("a");
    expect(expectOk(await storedIdOf({ media }, { ...medium, targetId: "b" }, 400))).toBeUndefined();
  });

  it("answers the failure of a store that cannot be read, and finds nothing when only this document cannot", async () => {
    const outage = failure("TRANSIENT", "store: could not read");
    expect(expectErr(await storedIdOf({ content: reading(outage) }, page, 400), "TRANSIENT")).toBe(outage);
    expect(
      expectOk(await storedIdOf({ content: reading(failure("VALIDATION", "no such id")) }, page, 400)),
    ).toBeUndefined();
  });

  it.each([
    [400, "other"],
    [401, undefined],
    [403, undefined],
  ])("after a refusal with %s, looks for a unique value only where the caller may write", async (status, byValue) => {
    const types = { pages: { kind: "multi", fields: { slug: { type: "slug", unique: true } } } };
    const holding = (id: string) =>
      boundaryCast<Content>(
        {
          model: () => ({ ...model, types }),
          get: async (_: string, asked: string) => ok(asked === id ? { id } : null),
          list: async () => ok({ items: [{ id: "other" }], total: 1 }),
        },
        "host",
      );
    const guessed = { ...page, data: { slug: "alt" } };
    expect(expectOk(await storedIdOf({ content: holding("other") }, guessed, status))).toBe(byValue);
    expect(expectOk(await storedIdOf({ content: holding("a") }, guessed, status))).toBe("a");
  });

  it("finds nothing for a user or a framing", async () => {
    for (const area of ["users", "framing"] as const)
      expect(
        expectOk(await storedIdOf({ media: answering(failure("NOT_FOUND", "gone")) }, { ...medium, area }, 400)),
      ).toBeUndefined();
  });
});

describe("uniqueMatches", () => {
  it("finds the stored document of a unique text or number without counting the matches", async () => {
    const db = createPersistenceSqlite({ file: ":memory:" });
    const content = await createContentDefault(
      {
        locales: ["de", "en"],
        defaultLocale: "de",
        types: {
          pages: {
            kind: "multi",
            fields: { slug: { type: "slug", unique: true, localized: true }, number: { type: "number", unique: true } },
          },
        },
      },
      db,
    );
    const first = expectOk(await content.create("pages", { slug: "kontakt", number: 1 })).id;
    const second = expectOk(await content.create("pages", { slug: "presse", number: 2 })).id;
    const prepared = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      expect(
        expectOk(
          await uniqueMatches(content, { collection: "pages", locale: "de", data: { slug: "kontakt", number: 1 } }),
        ),
      ).toEqual([first]);
      expect(
        expectOk(
          await uniqueMatches(content, { collection: "pages", locale: "de", data: { slug: "kontakt", number: 2 } }),
        ),
      ).toEqual([first, second]);
      expect(
        expectOk(
          await uniqueMatches(content, { collection: "pages", locale: "en", data: { slug: "kontakt", number: 3 } }),
        ),
      ).toEqual([]);
      expect(prepared.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes("COUNT("))).toEqual([]);
    } finally {
      prepared.mockRestore();
      db.close();
    }
  });
});
