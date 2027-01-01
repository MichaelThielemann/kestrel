import { describe, expect, it } from "vitest";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok } from "@michaelthielemann/kestrel/result";
import { declaredEntry } from "./declaredData.ts";
import { createRecorder } from "./record.ts";
import { sinceCheck, staleEnd } from "./sinceCheck.ts";
import type { RouteKind } from "./derive.ts";
import { ENTRIES, ENTRIES_SCHEMA, JOBS, JOBS_SCHEMA, UNSCHEDULED, type EntryRow, type JobRow } from "./store.ts";

const ROW: Omit<EntryRow, "id"> = {
  jobId: "job",
  n: 1,
  area: "content",
  collection: "pages",
  locale: "de",
  sourceId: "a",
  file: null,
  data: {},
  ...UNSCHEDULED,
  state: "running",
  passes: [],
  updatedAt: 0,
};

async function stored(row: Partial<EntryRow>, phase: JobRow["phase"] = "importing") {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
  expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
  expectOk(await db.createOne(JOBS, { id: "job", phase }));
  return { db, row: expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, ...row })) };
}

const readRow = async (db: ReturnType<typeof createFakePersistence>, id: string) =>
  expectOk(await db.findOne<EntryRow>(ENTRIES, { id }));

describe("the version of the stored document an entry is held to", () => {
  it.each([
    ["before", 5, 5],
    ["while", 6, 0],
  ])(
    "is the one the check read, when the document changed last %s the check run went on",
    async (_when, updatedAt, storedAt) => {
      const { db, row } = await stored({ runId: "run", pass: "check", claimedAt: 5 });
      const content = boundaryCast<Content>({ get: async () => ok({ id: "a", createdAt: 1, updatedAt }) }, "host");
      expectOk(
        await createRecorder({ db, content, now: () => 9 }).recordCheck("run", {
          check: { status: "changed", existingId: "a" },
        }),
      );
      expect((await readRow(db, row.id))?.storedAt).toBe(storedAt);
    },
  );

  it("moves on with a write of the job, only for the entries of the document that knew the version before it", async () => {
    const { db, row } = await stored({ runId: "run", pass: "import", storedAt: 5 });
    const others = [
      { n: 2, storedAt: 5 },
      { n: 3, storedAt: 4 },
      { n: 4, storedAt: 5, sourceId: "b" },
      { n: 5, storedAt: 5, jobId: "other" },
    ];
    const ids = [row.id];
    for (const other of others)
      ids.push(expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, state: "pending", ...other })).id);
    expect(expectOk(await createRecorder({ db, now: () => 9 }).recordWrite("run", { updatedAt: 7 }))).toBe(7);
    expect(await Promise.all(ids.map(async (id) => (await readRow(db, id))?.storedAt))).toEqual([7, 7, 4, 5, 5]);
  });

  it("is noted as 0 when nothing was stored, so that an entry without a note comes from a job checked before", async () => {
    const { db, row } = await stored({ runId: "run", pass: "check", claimedAt: 5 });
    expectOk(
      await createRecorder({ db, content: boundaryCast<Content>({}, "host"), now: () => 9 }).recordCheck("run", {}),
    );
    expect((await readRow(db, row.id))?.storedAt).toBe(0);
  });

  it("refuses the write of a run another run took over, and a place behind a step that wrote no document", async () => {
    const { db } = await stored({ runId: "later", pass: "import" });
    const recorder = createRecorder({ db, now: () => 9 });
    expectErr(await recorder.recordWrite("run", { updatedAt: 7 }), "CONFLICT");
    expectErr(await recorder.recordWrite("later", { ok: true }), "INTERNAL");
  });
});

describe("what the site does not declare, as the check notes it with an entry", () => {
  const completeness = createFakeCompleteness({ "pages.body": { entries: { kinds: { text: { known: ["type"] } } } } });
  const body = [{ type: "text" }, { type: "gone" }];
  const parts = { places: [{ path: "/body/1", kind: "type", name: "gone" }], total: 1, unhidden: 0 };
  const noted = async (
    check: ImportCheck,
    document: Record<string, unknown> | null,
    data: Record<string, unknown> = { title: "x", body },
  ) => {
    const { db, row } = await stored({ runId: "run", pass: "check", claimedAt: 5, data });
    const content = boundaryCast<Content>(
      {
        model: () => ({ types: { pages: { kind: "multi", fields: { title: "text", body: "json" } } } }),
        validate: (_type: string, given: unknown) => ({ ok: true, data: given }),
        get: async () => ok(document === null ? null : { id: "a", createdAt: 1, updatedAt: 5, ...document }),
      },
      "host",
    );
    expectOk(await createRecorder({ db, content, completeness, now: () => 9 }).recordCheck("run", { check }));
    return (await readRow(db, row.id))?.check;
  };

  it("are the parts of the file, unless the site holds the field with the same ones", async () => {
    const same: ImportCheck = { status: "unchanged", existingId: "a" };
    expect(await noted({ status: "new" }, null)).toEqual({ status: "new", refs: [], undeclaredInFile: parts });
    expect(await noted(same, { title: "x", body: [{ type: "text" }] })).toEqual({
      ...same,
      refs: [],
      undeclaredInFile: parts,
    });
    expect(await noted(same, { title: "x", body })).toEqual({ ...same, refs: [] });
    expect(await noted({ status: "changed", existingId: "a", reason: "differs" }, { title: "y", body })).toEqual({
      status: "changed",
      existingId: "a",
      reason: "differs",
      refs: [],
    });
  });

  it("are for a conflict also the parts of the document an overwrite replaces", async () => {
    const taken: ImportCheck = { status: "conflict", existingId: "a", reason: "path" };
    expect(await noted(taken, { title: "y", body }, { title: "x", body: [{ type: "text" }] })).toEqual({
      ...taken,
      refs: [],
      undeclared: parts,
    });
    expect(await noted(taken, { title: "y", body })).toEqual({ ...taken, refs: [] });
  });
});

describe("an entry whose document changes between the check and the write", () => {
  const completeness = createFakeCompleteness({ "pages.body": { entries: { kinds: { text: { known: ["type"] } } } } });
  const model = {
    model: () => ({
      types: {
        pages: {
          kind: "multi",
          fields: { title: { type: "text", localized: true }, body: { type: "json", localized: true } },
        },
      },
    }),
    validate: (_type: string, given: unknown) => ({ ok: true, data: given }),
  };
  const data = { title: "x", body: [{ type: "gone" }] };
  const document = { id: "a", createdAt: 1, updatedAt: 7, title: "y", body: data.body };
  const emptied = { ...document, updatedAt: 8, title: null, body: null };

  it("is judged by one read, whose version the write is held to", async () => {
    const { db, row } = await stored({ pass: "import", storedAt: 7, data });
    const answers = [document, emptied];
    const content = boundaryCast<Content>({ ...model, get: async () => ok(answers.shift() ?? null) }, "host");
    const declared = expectOk(await declaredEntry({ content, completeness }, row, "update", data, "a"));
    expect(declared).toEqual({ data: { title: "x" }, held: { body: data.body }, document });
    expect(expectOk(await sinceCheck({ db, content }, row, "update", declared, data, {}))).toEqual({
      query: { expectedUpdatedAt: 7 },
    });
    expect(answers).toHaveLength(1);
  });

  it("is left alone when the language is empty by now and the check did not note the parts of the file", async () => {
    const parts = { places: [{ path: "/body/0", kind: "type" as const, name: "gone" }], total: 1, unhidden: 0 };
    const content = boundaryCast<Content>({ ...model, get: async () => ok(emptied) }, "host");
    for (const [undeclaredInFile, since] of [
      [undefined, { ends: { state: "settled", outcome: "skipped", reason: "changed-since-check", failure: null } }],
      [parts, { query: { expectedUpdatedAt: 8 }, held: { storedAt: 8 } }],
    ] as const) {
      const { db, row } = await stored({
        pass: "import",
        storedAt: 7,
        data,
        check: { status: "changed", ...(undeclaredInFile === undefined ? {} : { undeclaredInFile }) },
      });
      const declared = expectOk(await declaredEntry({ content, completeness }, row, "update", data, "a"));
      expect(declared.inFile).toEqual(parts);
      expect(expectOk(await sinceCheck({ db, content }, row, "update", declared, data, {}))).toEqual(since);
    }
  });
});

describe("filling in the references of an entry without a noted version", () => {
  const fields = {
    title: "text",
    status: "text",
    next: { type: "ref", to: "pages" },
    parent: { type: "ref", to: "pages" },
    body: "json",
  };
  const refs = [
    { target: "pages", id: "old-parent", field: "parent", via: "field" as const, required: false },
    { target: "pages", id: "old-link", field: "body", via: "body" as const, required: false },
  ];
  const ids = { "pages:old-parent": "new-parent", "pages:old-link": "new-link", "pages:b": "new-b" };
  const data = {
    title: "Eins",
    status: "published",
    next: "b",
    parent: "old-parent",
    body: [{ link: "old-link", text: "x" }],
  };
  const written = {
    id: "a",
    createdAt: 1,
    updatedAt: 8,
    title: "Eins",
    status: "draft",
    next: null,
    parent: "new-parent",
    body: [{ link: "new-link", text: "x" }],
  };
  const notes = [
    { reason: "state-not-kept", document: "a", locale: "de", field: "status", value: "published", written: "draft" },
  ];

  it.each([
    [
      "writes them when the rest is what the import wrote, with new ids and the state it kept",
      {},
      { query: { expectedUpdatedAt: 8 }, held: { storedAt: 8 } },
    ],
    [
      "leaves the document alone when another field differs",
      { body: [] },
      { ends: { state: "settled", reason: "version-not-noted", failure: null } },
    ],
  ])("%s", async (_name, changed, since) => {
    const { db, row } = await stored({
      pass: "relink",
      outcome: "deferred",
      defer: ["next"],
      notes,
      check: { status: "new", refs },
    });
    const content = boundaryCast<Content>(
      {
        model: () => ({ types: { pages: { kind: "multi", fields } } }),
        validate: (_type: string, given: Record<string, unknown>) => ({ ok: true, data: given }),
      },
      "host",
    );
    expect(
      expectOk(await sinceCheck({ db, content }, row, "update", { document: { ...written, ...changed } }, data, ids)),
    ).toEqual(since);
  });

  it("writes them too when the import took characters out of a text inside a field", async () => {
    const corrected = {
      reason: "corrected",
      document: "a",
      locale: "de",
      field: "body",
      value: "x\u0000",
      written: "x",
      path: "/body/0/text",
      changes: ["control-characters"],
      removed: ["U+0000"],
    };
    const { db, row } = await stored({
      pass: "relink",
      outcome: "deferred",
      defer: ["next"],
      notes: [...notes, corrected],
      check: { status: "new", refs },
    });
    const content = boundaryCast<Content>(
      {
        model: () => ({ types: { pages: { kind: "multi", fields } } }),
        validate: (_type: string, given: Record<string, unknown>) => ({ ok: true, data: storableTexts(given) }),
      },
      "host",
    );
    const sent = { ...data, body: [{ link: "old-link", text: "x\u0000" }] };
    expect(expectOk(await sinceCheck({ db, content }, row, "update", { document: written }, sent, ids))).toEqual({
      query: { expectedUpdatedAt: 8 },
      held: { storedAt: 8 },
    });
  });
});

describe("the end of a run whose write found another version", () => {
  const stale = (updatedAt: number) => ({ status: 409, details: { reason: "stale", updatedAt } });
  const again = (attempts: number) => ({ state: "pending", generation: 4, runId: null, attempts });

  it.each([
    ["runs again without counting when the job wrote that version", {}, 7, again(2)],
    ["runs again when somebody else wrote it", {}, 8, again(3)],
    [
      "leaves the document alone when that goes on",
      { attempts: 5 },
      8,
      { state: "settled", outcome: "skipped", reason: "changed-since-check", failure: null },
    ],
    [
      "keeps the outcome of an entry that waited for its references",
      { attempts: 5, pass: "relink" as const },
      8,
      { state: "settled", reason: "changed-since-check", failure: null },
    ],
  ])("%s", async (_name, row, updatedAt, patch) => {
    const { db, row: held } = await stored({ pass: "import", generation: 3, attempts: 3, storedAt: 7, ...row });
    expect(expectOk(await staleEnd(db, held, stale(updatedAt), 5))).toEqual(patch);
  });

  it("takes a version for its own that later writes of the job have moved on from", async () => {
    const { db, row } = await stored({ pass: "import", runId: "first", generation: 3, attempts: 3, storedAt: 5 });
    const recorder = createRecorder({ db, now: () => 9 });
    for (const [n, updatedAt] of [
      [2, 6],
      [3, 7],
    ] as const) {
      expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, n, runId: `other-${n}`, storedAt: updatedAt - 1 }));
      expectOk(await recorder.recordWrite(`other-${n}`, { updatedAt }));
    }
    const held = await readRow(db, row.id);
    if (held === null) throw new Error("the entry is gone");
    expect(held.storedAt).toBe(7);
    expect(expectOk(await staleEnd(db, held, stale(6), 3))).toEqual(again(2));
  });

  it("ends as cancelled with its job, and says nothing about any other end", async () => {
    const { db, row } = await stored({ pass: "import", storedAt: 7 }, "cancelled");
    expect(expectOk(await staleEnd(db, row, stale(7), 5))).toEqual({ state: "settled", outcome: "cancelled" });
    expect(expectOk(await staleEnd(db, { ...row, pass: "relink" }, stale(7), 5))).toEqual({
      state: "settled",
      reason: "relink-not-run",
    });
    for (const end of [{ status: 200 }, { status: 409, details: { reason: "exists" } }])
      expect(expectOk(await staleEnd(db, row, end, 5))).toBeNull();
    expect(expectOk(await staleEnd(db, { ...row, pass: "check" }, stale(8), 5))).toBeNull();
  });
});

describe("the state of the stored account an entry is held to", () => {
  const USER = { area: "users", collection: null, locale: null } as const;
  const LEFT = { state: "settled", outcome: "skipped", failure: null };
  const look = async (row: Partial<EntryRow>, kind: RouteKind, accountState?: string | null) => {
    const { db, row: held } = await stored({ pass: "import", ...USER, ...row });
    const user = accountState === undefined ? null : { accountState };
    return expectOk(await sinceCheck({ db }, held, kind, {}, {}, {}, user));
  };

  it.each([
    ["users", "updateUser"],
    ["flag", "activateUser"],
    ["flag", "deactivateUser"],
  ] as const)("is the one noted at the user, for an entry of %s by %s", async (area, kind) => {
    expect(await look({ area }, kind, "state")).toEqual({ account: "state" });
    for (const none of [null, undefined])
      expect(await look({ area }, kind, none)).toEqual({ ends: { ...LEFT, reason: "version-not-noted" } });
  });

  it("is none for an entry that creates its account, a check run, and every area whose import writes over nothing", async () => {
    expect(await look({}, "user", null)).toEqual({});
    expect(await look({ pass: "check" }, "updateUser", null)).toEqual({});
    for (const [area, kind] of [
      ["media", "upload"],
      ["details", "details"],
      ["framing", "framing"],
    ] as const)
      expect(await look({ area }, kind)).toEqual({});
  });

  it.each(["users", "flag"] as const)(
    "leaves the account alone when the write of an entry of %s finds another one",
    async (area) => {
      const { db, row } = await stored({ pass: "import", attempts: 1, ...USER, area });
      const end = (reason: string, status = 409) => staleEnd(db, row, { status, details: { reason } }, 5);
      expect(expectOk(await end("account-changed"))).toEqual({ ...LEFT, reason: "changed-since-check" });
      for (const reason of ["stale", "username"]) expect(expectOk(await end(reason))).toBeNull();
    },
  );

  it("is that of no entry any more once another one of the file has changed the account, also while its run is on", async () => {
    const { db, row } = await stored({ runId: "run", pass: "import", accountState: "checked", ...USER });
    const ids: string[] = [];
    for (const other of [
      { sourceId: "same", accountState: "checked" },
      { sourceId: "other", accountState: "theirs" },
    ])
      ids.push(expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, ...USER, ...other })).id);
    const recorder = createRecorder({ db, now: () => 9 });
    expectOk(await recorder.recordAccount("run", "checked"));
    const states = () => Promise.all(ids.map(async (id) => (await readRow(db, id))?.accountState));
    expect(await states()).toEqual(["checked", "theirs"]);
    expectOk(await recorder.recordAccount("run", "written"));
    expect((await readRow(db, row.id))?.accountState).toBe("written");
    const marked = (await states())[0];
    expect(await states()).toEqual([expect.not.stringMatching(/^(checked|written)$/), "theirs"]);
    const same = { ...LEFT, reason: "same-account" };
    expect(await look({}, "updateUser", marked)).toEqual({ ends: same });
    const event = { status: 409, details: { reason: "account-changed" } };
    for (const area of ["users", "flag"] as const)
      expect(expectOk(await staleEnd(db, { ...row, area, sourceId: "same" }, event, 5))).toEqual(same);
  });

  it("is noted by the check, and by a write for both entries of the account", async () => {
    const { db, row } = await stored({ runId: "run", pass: "check", claimedAt: 5, ...USER });
    const recorder = createRecorder({ db, now: () => 9 });
    expectOk(await recorder.recordCheck("run", { check: { status: "changed", existingId: "a" }, account: "checked" }));
    expect((await readRow(db, row.id))?.accountState).toBe("checked");
    expectOk(await db.updateOne<EntryRow>(ENTRIES, row.id, { state: "settled", runId: null }));
    const others = [{ sourceId: "b" }, { jobId: "other" }];
    const ids = [];
    for (const other of others)
      ids.push(
        expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, ...USER, accountState: "theirs", ...other })).id,
      );
    expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, ...USER, area: "flag", runId: "flag" }));
    expect(expectOk(await recorder.recordAccount("flag", "written"))).toBe("written");
    expect((await readRow(db, row.id))?.accountState).toBe("written");
    for (const id of ids) expect((await readRow(db, id))?.accountState).toBe("theirs");
  });

  it("refuses the write of a run another run took over, and a place behind a step that wrote no account", async () => {
    const { db, row } = await stored({ runId: "run", pass: "import", accountState: "checked", ...USER });
    const recorder = createRecorder({ db, now: () => 9 });
    expectErr(await recorder.recordAccount("earlier", "written"), "CONFLICT");
    expectErr(await recorder.recordAccount("run", undefined), "INTERNAL");
    expect((await readRow(db, row.id))?.accountState).toBe("checked");
  });
});
