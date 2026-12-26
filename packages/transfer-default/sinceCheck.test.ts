import { describe, expect, it } from "vitest";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok } from "@michaelthielemann/kestrel/result";
import { createRecorder } from "./record.ts";
import { sinceCheck, staleEnd } from "./sinceCheck.ts";
import { ENTRIES, ENTRIES_SCHEMA, JOBS, JOBS_SCHEMA, UNSCHEDULED, type EntryRow, type JobRow } from "./store.ts";

const ROW: Omit<EntryRow, "id"> = { jobId: "job", n: 1, area: "content", collection: "pages", locale: "de", sourceId: "a", file: null, data: {}, ...UNSCHEDULED, state: "running", passes: [], updatedAt: 0 };

async function stored(row: Partial<EntryRow>, phase: JobRow["phase"] = "importing") {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
  expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
  expectOk(await db.createOne(JOBS, { id: "job", phase }));
  return { db, row: expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, ...row })) };
}

const readRow = async (db: ReturnType<typeof createFakePersistence>, id: string) => expectOk(await db.findOne<EntryRow>(ENTRIES, { id }));

describe("the version of the stored document an entry is held to", () => {
  it.each([["before", 5, 5], ["while", 6, 0]])("is the one the check read, when the document changed last %s the check run went on", async (_when, updatedAt, storedAt) => {
    const { db, row } = await stored({ runId: "run", pass: "check", claimedAt: 5 });
    const content = boundaryCast<Content>({ get: async () => ok({ id: "a", createdAt: 1, updatedAt }) }, "host");
    expectOk(await createRecorder({ db, content, now: () => 9 }).recordCheck("run", { check: { status: "changed", existingId: "a" } }));
    expect((await readRow(db, row.id))?.storedAt).toBe(storedAt);
  });

  it("moves on with a write of the job, only for the entries of the document that knew the version before it", async () => {
    const { db, row } = await stored({ runId: "run", pass: "import", storedAt: 5 });
    const others = [{ n: 2, storedAt: 5 }, { n: 3, storedAt: 4 }, { n: 4, storedAt: 5, sourceId: "b" }, { n: 5, storedAt: 5, jobId: "other" }];
    const ids = [row.id];
    for (const other of others) ids.push(expectOk(await db.createOne<EntryRow>(ENTRIES, { ...ROW, state: "pending", ...other })).id);
    expect(expectOk(await createRecorder({ db, now: () => 9 }).recordWrite("run", { updatedAt: 7 }))).toBe(7);
    expect(await Promise.all(ids.map(async (id) => (await readRow(db, id))?.storedAt))).toEqual([7, 7, 4, 5, 5]);
  });

  it("is noted as 0 when nothing was stored, so that an entry without a note comes from a job checked before", async () => {
    const { db, row } = await stored({ runId: "run", pass: "check", claimedAt: 5 });
    expectOk(await createRecorder({ db, content: boundaryCast<Content>({}, "host"), now: () => 9 }).recordCheck("run", {}));
    expect((await readRow(db, row.id))?.storedAt).toBe(0);
  });

  it("refuses the write of a run another run took over, and a place behind a step that wrote no document", async () => {
    const { db } = await stored({ runId: "later", pass: "import" });
    const recorder = createRecorder({ db, now: () => 9 });
    expectErr(await recorder.recordWrite("run", { updatedAt: 7 }), "CONFLICT");
    expectErr(await recorder.recordWrite("later", { ok: true }), "INTERNAL");
  });
});

describe("filling in the references of an entry without a noted version", () => {
  const fields = { title: "text", status: "text", next: { type: "ref", to: "pages" }, parent: { type: "ref", to: "pages" }, body: "json" };
  const refs = [{ target: "pages", id: "old-parent", field: "parent", via: "field" as const, required: false }, { target: "pages", id: "old-link", field: "body", via: "body" as const, required: false }];
  const ids = { "pages:old-parent": "new-parent", "pages:old-link": "new-link", "pages:b": "new-b" };
  const data = { title: "Eins", status: "published", next: "b", parent: "old-parent", body: [{ link: "old-link", text: "x" }] };
  const written = { id: "a", createdAt: 1, updatedAt: 8, title: "Eins", status: "draft", next: null, parent: "new-parent", body: [{ link: "new-link", text: "x" }] };
  const notes = [{ reason: "state-not-kept", document: "a", locale: "de", field: "status", value: "published", written: "draft" }];

  it.each([
    ["writes them when the rest is what the import wrote, with new ids and the state it kept", {}, { query: { expectedUpdatedAt: 8 }, held: { storedAt: 8 } }],
    ["leaves the document alone when another field differs", { body: [] }, { ends: { state: "settled", reason: "version-not-noted", failure: null } }],
  ])("%s", async (_name, changed, since) => {
    const { db, row } = await stored({ pass: "relink", outcome: "deferred", defer: ["next"], notes, check: { status: "new", refs } });
    const content = boundaryCast<Content>({ get: async () => ok({ ...written, ...changed }), model: () => ({ types: { pages: { kind: "multi", fields } } }), validate: (_type: string, given: Record<string, unknown>) => ({ ok: true, data: given }) }, "host");
    expect(expectOk(await sinceCheck({ db, content }, row, "update", "a", data, ids))).toEqual(since);
  });

  it("writes them too when the import took characters out of a text inside a field", async () => {
    const corrected = { reason: "corrected", document: "a", locale: "de", field: "body", value: "x\u0000", written: "x", path: "/body/0/text", changes: ["control-characters"], removed: ["U+0000"] };
    const { db, row } = await stored({ pass: "relink", outcome: "deferred", defer: ["next"], notes: [...notes, corrected], check: { status: "new", refs } });
    const content = boundaryCast<Content>({ get: async () => ok(written), model: () => ({ types: { pages: { kind: "multi", fields } } }), validate: (_type: string, given: Record<string, unknown>) => ({ ok: true, data: storableTexts(given) }) }, "host");
    const sent = { ...data, body: [{ link: "old-link", text: "x\u0000" }] };
    expect(expectOk(await sinceCheck({ db, content }, row, "update", "a", sent, ids))).toEqual({ query: { expectedUpdatedAt: 8 }, held: { storedAt: 8 } });
  });
});

describe("the end of a run whose write found another version", () => {
  const stale = (updatedAt: number) => ({ status: 409, details: { reason: "stale", updatedAt } });
  const again = (attempts: number) => ({ state: "pending", generation: 4, runId: null, attempts });

  it.each([
    ["runs again without counting when the job wrote that version", {}, 7, again(2)],
    ["runs again when somebody else wrote it", {}, 8, again(3)],
    ["leaves the document alone when that goes on", { attempts: 5 }, 8, { state: "settled", outcome: "skipped", reason: "changed-since-check", failure: null }],
    ["keeps the outcome of an entry that waited for its references", { attempts: 5, pass: "relink" as const }, 8, { state: "settled", reason: "changed-since-check", failure: null }],
  ])("%s", async (_name, row, updatedAt, patch) => {
    const { db, row: held } = await stored({ pass: "import", generation: 3, attempts: 3, storedAt: 7, ...row });
    expect(expectOk(await staleEnd(db, held, stale(updatedAt), 5))).toEqual(patch);
  });

  it("takes a version for its own that later writes of the job have moved on from", async () => {
    const { db, row } = await stored({ pass: "import", runId: "first", generation: 3, attempts: 3, storedAt: 5 });
    const recorder = createRecorder({ db, now: () => 9 });
    for (const [n, updatedAt] of [[2, 6], [3, 7]] as const) {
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
    expect(expectOk(await staleEnd(db, { ...row, pass: "relink" }, stale(7), 5))).toEqual({ state: "settled", reason: "relink-not-run" });
    for (const end of [{ status: 200 }, { status: 409, details: { reason: "exists" } }]) expect(expectOk(await staleEnd(db, row, end, 5))).toBeNull();
    expect(expectOk(await staleEnd(db, { ...row, pass: "check" }, stale(8), 5))).toBeNull();
  });
});
