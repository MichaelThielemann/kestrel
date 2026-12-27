import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import type { ImportPathCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { judgedRows } from "./rejudge.ts";
import type { EntryCheck, EntryRow, JobRow } from "./store.ts";

const text = { type: "text", localized: true };
const TYPES = {
  pages: { kind: "multi", fields: { title: text, body: { type: "json", localized: true }, slug: "slug" } },
};
const HIDDEN = { type: "text", hidden: true };
const SHOWN = { type: "text" };

type Stored = Record<string, unknown> | KestrelError | null;

const reading = (stored: Stored): Content =>
  boundaryCast<Content>(
    {
      model: () => ({ types: TYPES }),
      validate: (_type: string, data: unknown) => ({ ok: true, data }),
      get: async () => (stored instanceof Error || (stored !== null && "code" in stored) ? err(stored) : ok(stored)),
    },
    "host",
  );

const job = (omitHiddenBlockFields: Record<string, string[]> | null = null) =>
  boundaryCast<JobRow>({ id: "job", manifest: null, omitHiddenBlockFields }, "host");

async function judge(
  first: EntryCheck,
  second: EntryCheck,
  content: Content,
  data: Record<string, unknown> = { title: "New" },
  of = job(),
  completeness?: Completeness,
  contentLocales?: ContentLocales,
) {
  const row = (n: number, locale: string, check: EntryCheck) => ({
    id: String(n),
    n,
    area: "content",
    collection: "pages",
    locale,
    sourceId: "file",
    outcome: null,
    data,
    check,
  });
  const rows = boundaryCast<EntryRow[]>([row(0, "de", first), row(1, "en", second)], "host");
  const written: unknown[] = [];
  const db = boundaryCast<Persistence>(
    {
      findMany: async () => ok({ items: rows, total: rows.length }),
      findOne: async (_: string, { id }: { id: string }) => ok(rows.find((one) => one.id === id) ?? null),
      updateOne: async (_: string, id: string, patch: { check: unknown }) => {
        written.push([id, patch.check]);
        return ok(null);
      },
    },
    "host",
  );
  return {
    judged: await judgedRows(
      db,
      {
        content,
        ...(contentLocales === undefined ? {} : { contentLocales }),
        ...(completeness === undefined ? {} : { completeness }),
      },
      of,
      () => 1,
    ),
    written,
  };
}

const FIRST: EntryCheck = { status: "changed", existingId: "stored", reason: "differs" };
const OLD = { id: "stored", title: "Old", body: null, slug: "alt" };
const pathOf = (conflict: ImportPathCheck["conflict"]): ImportPathCheck => ({ path: "/en/alt", conflict });

describe("judgedRows on many entries", () => {
  it("paces itself once for each entry it reads and once for each it judges", async () => {
    let paces = 0;
    const rows = Array.from({ length: 3 }, (_, n) => ({
      id: String(n),
      n,
      area: "content",
      collection: "pages",
      locale: "de",
      sourceId: String(n),
      outcome: null,
      data: {},
      check: null,
    }));
    const db = boundaryCast<Persistence>({ findMany: async () => ok({ items: rows, total: rows.length }) }, "host");
    await judgedRows(
      db,
      { content: reading(null) },
      job(),
      () => 1,
      async () => void (paces += 1),
    );
    expect(paces).toBeGreaterThanOrEqual(6);
  });
});

describe("judgedRows", () => {
  it("stores the new verdict with the entry and keeps what else the check found", async () => {
    const refs = [{ target: "pages", id: "a", field: "body", via: "body" as const, required: false }];
    const incomplete = { action: "offline" as const, gaps: [], total: 0 };
    const { judged, written } = await judge(
      FIRST,
      { status: "new", refs, incomplete, path: pathOf(null) },
      reading(OLD),
    );
    const check = { status: "changed", existingId: "stored", reason: "differs", refs, incomplete, path: pathOf(null) };
    expect(expectOk(judged).map((row) => row.check)).toEqual([FIRST, check]);
    expect(written).toEqual([["1", check]]);
  });

  it("forgets the empty fields of a language that is not written, since it is the same as the stored one", async () => {
    const { judged } = await judge(
      FIRST,
      { status: "new", incomplete: { action: "skip", gaps: [], total: 0 } },
      reading(OLD),
      { title: "Old" },
    );
    expect(expectOk(judged)[1]?.check).toEqual({ status: "unchanged", existingId: "stored" });
  });

  it("names what the write deletes of the document it goes to, and forgets it with the document it was judged against", async () => {
    const completeness = createFakeCompleteness({
      "pages.body": { entries: { kinds: { text: { known: ["type"] } } } },
    });
    const stored = { ...OLD, body: [HIDDEN] };
    const undeclared = {
      places: [{ path: "/body/0/hidden", kind: "member" as const, name: "hidden" }],
      total: 1,
      unhidden: 1,
    };
    const { judged } = await judge(
      FIRST,
      { status: "new" },
      reading(stored),
      { title: "New", body: [SHOWN] },
      job(),
      completeness,
    );
    expect(expectOk(judged)[1]?.check).toEqual({ ...FIRST, undeclared });
    const kept = await judge(
      FIRST,
      { status: "new", undeclared },
      reading(stored),
      { title: "New" },
      job(),
      completeness,
    );
    expect(expectOk(kept.judged)[1]?.check).toEqual(FIRST);
    const path = pathOf({ reason: "taken", id: "other" });
    const taken = await judge(
      FIRST,
      { status: "new", path },
      reading(stored),
      { title: "New", body: [SHOWN] },
      job(),
      completeness,
    );
    expect(expectOk(taken.judged)[1]?.check).toEqual({
      status: "conflict",
      existingId: "stored",
      reason: "path",
      undeclared,
      path,
    });
  });

  it("does not take the path of the document itself for a taken one", async () => {
    const { judged } = await judge(
      FIRST,
      { status: "conflict", reason: "path", path: pathOf({ reason: "taken", id: "stored" }) },
      reading(OLD),
    );
    expect(expectOk(judged)[1]?.check).toEqual({ ...FIRST, path: pathOf(null) });
  });

  it("keeps the conflict with a path or a unique value of yet another document", async () => {
    const path = pathOf({ reason: "taken", id: "other" });
    const taken = await judge(FIRST, { status: "conflict", reason: "path", path }, reading({ ...OLD, title: null }));
    expect(expectOk(taken.judged)[1]?.check).toEqual({
      status: "conflict",
      existingId: "stored",
      reason: "path",
      path,
    });
    const unique = await judge(FIRST, { status: "unchanged", existingId: "other" }, reading(OLD));
    expect(expectOk(unique.judged)[1]?.check).toEqual({ status: "conflict", existingId: "stored", reason: "unique" });
  });

  it("compares without what the site does not declare and names it, and leaves a field alone that the site holds with the same parts", async () => {
    const completeness = createFakeCompleteness({
      "pages.body": { entries: { kinds: { text: { known: ["type"] } } } },
    });
    const undeclaredInFile = {
      places: [{ path: "/body/1", kind: "type" as const, name: "gone" }],
      total: 1,
      unhidden: 0,
    };
    const second: EntryCheck = { status: "new", undeclaredInFile };
    const judgedWith = async (stored: Record<string, unknown>, title = "Old") =>
      expectOk(
        (
          await judge(
            FIRST,
            second,
            reading({ ...OLD, ...stored }),
            { title, body: [SHOWN, { type: "gone" }] },
            job(),
            completeness,
          )
        ).judged,
      )[1]?.check;
    expect(await judgedWith({ body: [SHOWN, { type: "gone" }] })).toEqual({
      status: "unchanged",
      existingId: "stored",
    });
    expect(await judgedWith({ body: [SHOWN] })).toEqual({
      status: "unchanged",
      existingId: "stored",
      undeclaredInFile,
    });
    expect(await judgedWith({ body: [SHOWN] }, "New")).toEqual({ ...FIRST, undeclaredInFile });
    expect(await judgedWith({ body: [SHOWN, { type: "gone" }] }, "New")).toEqual(FIRST);
    expect(await judgedWith({ body: [{ type: "gone" }] }, "New")).toEqual({
      ...FIRST,
      undeclared: { ...undeclaredInFile, places: [{ path: "/body/0", kind: "type", name: "gone" }] },
      undeclaredInFile,
    });
    expect(await judgedWith({ title: null, body: null })).toEqual({ status: "new", undeclaredInFile });
  });

  it("compares without the hidden blocks the import leaves out", async () => {
    const data = { title: "Old", body: [HIDDEN, SHOWN] };
    const stored = { ...OLD, body: [HIDDEN, SHOWN] };
    expect(expectOk((await judge(FIRST, { status: "new" }, reading(stored), data)).judged)[1]?.check?.status).toBe(
      "unchanged",
    );
    expect(
      expectOk((await judge(FIRST, { status: "new" }, reading(stored), data, job({ pages: ["body"] }))).judged)[1]
        ?.check,
    ).toEqual(FIRST);
  });

  it("calls a language changed whose stored text cannot be read, and ends with the failure of a store that is out", async () => {
    const unreadable = await judge(FIRST, { status: "new" }, reading(failure("VALIDATION", "no such document")));
    expect(expectOk(unreadable.judged)[1]?.check).toEqual(FIRST);
    const outage = failure("TRANSIENT", "store: could not read");
    const { judged, written } = await judge(FIRST, { status: "new" }, reading(outage));
    expect(expectErr(judged, "TRANSIENT")).toBe(outage);
    expect(written).toEqual([]);
  });

  it.each([
    ["new where nothing was saved in it", ["de"], { status: "new" }],
    [
      "unchanged where it was begun and has no text and no address",
      ["de", "en"],
      { status: "unchanged", existingId: "stored" },
    ],
  ])("calls a language that brings nothing but empty texts %s", async (_, stored, check) => {
    const contentLocales = {
      storedLocales: async () => ok(stored),
      amend: () => Promise.reject(new Error("not asked for")),
    };
    const { judged } = await judge(
      FIRST,
      { status: "changed", reason: "differs" },
      reading({ ...OLD, title: null, _translations: { de: true, en: false } }),
      { title: null },
      job(),
      undefined,
      contentLocales,
    );
    expect(expectOk(judged)[1]?.check).toEqual(check);
  });

  it.each([
    [
      "no text, and the document neither",
      { title: null },
      { title: null },
      { status: "unchanged", existingId: "stored" },
    ],
    ["a text, and the document none", { title: null }, { title: "New" }, { status: "new" }],
    ["another text than the document", { title: "Old" }, { title: "New" }, FIRST],
    ["no text where the document has one", { title: "Old" }, { title: null }, FIRST],
  ])(
    "goes by the texts alone where the provider answers content@1 only: the file has %s",
    async (_, stored, data, check) => {
      for (const en of [false, true]) {
        const { judged } = await judge(
          FIRST,
          { status: "changed", reason: "differs" },
          reading({ ...OLD, ...stored, _translations: { de: true, en } }),
          data,
        );
        expect(expectOk(judged)[1]?.check, String(en)).toEqual(check);
      }
    },
  );

  it.each([
    ["was refused", FIRST, { status: "invalid", reason: "check-failed" }],
    ["was compared with that document already", FIRST, FIRST],
    ["belongs to a document nothing stored stands for", { status: "new" }, { status: "new" }],
  ] satisfies Array<[string, EntryCheck, EntryCheck]>)(
    "leaves the verdict of a language alone that %s",
    async (_, first, second) => {
      const { judged, written } = await judge(first, second, reading(OLD));
      expect(expectOk(judged).map((row) => row.check)).toEqual([first, second]);
      expect(written).toEqual([]);
    },
  );

  it("leaves the verdict alone when the document is gone", async () => {
    const { judged, written } = await judge(FIRST, { status: "new" }, reading(null));
    expect(expectOk(judged)[1]?.check).toEqual({ status: "new" });
    expect(written).toEqual([]);
  });
});
