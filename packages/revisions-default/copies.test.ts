import { describe, expect, it } from "vitest";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Manifest } from "@michaelthielemann/kestrel";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createCopies } from "./copies.ts";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step, StepFactory } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { workingCopyProblems } from "./copies.attach.ts";
import { COPIES } from "./copies.ts";
import { ENTRIES } from "./impl.ts";
import module, { configSchema, type Instance } from "./module.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: { type: "text", localized: true },
        status: { type: "text", localized: true },
        state: { type: "text", localized: true },
      },
    },
  },
};

function depsWith(providers: Map<string, unknown>, logger: Logger = silentLogger): Deps {
  return {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

const helpers: Record<string, Step | StepFactory> = {
  "test.as": async (ctx: Context) => {
    const id = ctx.params.as ?? "alice";
    return ok({ ...ctx, identity: { id, claims: { username: id } } });
  },
  "test.keep": async (ctx: Context) => ok({ ...ctx, keptFields: { except: ["title"] } }),
};

interface Wired {
  db: ReturnType<typeof createFakePersistence>;
  content: Content;
  revisions: Instance;
  run(steps: Array<string | { atomic: string[] }>, input: Record<string, unknown>): Promise<RunResult>;
}

async function wire(
  config: Record<string, unknown> = { workingCopies: ["pages"] },
  db = createFakePersistence(),
  types = model.types,
  logger: Logger = silentLogger,
): Promise<Wired> {
  const content = await createContentDefault({ ...model, types }, db);
  const revisions = boundaryCast<Instance>(
    await module.setup(
      configSchema.parse(config),
      depsWith(
        new Map<string, unknown>([
          [PERSISTENCE.name, db],
          [CONTENT.name, content],
        ]),
        logger,
      ),
    ),
    "host",
  );
  const run = (steps: Array<string | { atomic: string[] }>, input: Record<string, unknown>): Promise<RunResult> =>
    runPipeline(definePipeline({ name: "test", steps }), input, {
      modules: [
        { module, instance: revisions },
        { module: contentModule, instance: { ...content, maxLimit: 200 } },
      ],
      steps: helpers,
      writes: { "test.as": ["identity"], "test.keep": ["keptFields"] },
      atomicScope: db.scope.bind(db),
    });
  return { db, content, revisions, run };
}

const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

async function seed(
  wired: Wired,
  fields: Record<string, unknown> = { title: "Live", status: "published" },
  locale = "de",
): Promise<{ id: string; updatedAt: number }> {
  const created = await wired.run(["content.create:pages", "revisions.record:pages"], {
    body: { ...fields, locale },
    payload: { ...fields, locale },
  });
  expect(created.status).toBe(200);
  const document = record(created.result);
  return { id: String(document.id), updatedAt: Number(document.updatedAt) };
}

const save = (
  wired: Wired,
  as: string,
  id: string,
  expectedUpdatedAt: number,
  fields: Record<string, unknown>,
  steps = "revisions.saveCopy:pages",
  locale = "de",
): Promise<RunResult> =>
  wired.run(["test.as", steps], {
    params: { id, as },
    query: { locale, expectedUpdatedAt },
    body: fields,
    payload: { locale, expectedUpdatedAt, ...fields },
  });

const read = (wired: Wired, as: string, id: string, locale = "de"): Promise<RunResult> =>
  wired.run(["test.as", "revisions.readCopy:pages"], { params: { id, as }, query: { locale } });

describe("revisions/default working copies: fields a run must leave as they are", () => {
  const kept = (
    wired: Wired,
    steps: Array<string | { atomic: string[] }>,
    id: string,
    query: Record<string, unknown>,
    body: Record<string, unknown> = {},
  ) =>
    wired.run(["test.as", "test.keep", ...steps], {
      params: { id },
      query: { locale: "de", ...query },
      body,
      payload: { locale: "de", ...query, ...body },
    });
  const change = async (wired: Wired, id: string, fields: Record<string, unknown>) =>
    Number(
      record(
        (
          await wired.run(["content.update:pages", "revisions.record:pages"], {
            params: { id },
            body: { locale: "de", ...fields },
          })
        ).result,
      ).updatedAt,
    );

  it("take them from the copy, and from the document when there is none, and answer neither", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired, { title: "Live", status: "published", state: "one" });
    const first = await kept(
      wired,
      ["revisions.saveCopy:pages"],
      id,
      { expectedUpdatedAt: updatedAt },
      { title: "Draft" },
    );
    expect(first).toMatchObject({ status: 200, result: { snapshot: { title: "Draft" } } });
    expect(record(first.result).snapshot).toEqual({ title: "Draft" });
    expect(record((await read(wired, "alice", id)).result).snapshot).toEqual({
      title: "Draft",
      status: "published",
      state: "one",
    });
    const second = await save(wired, "bob", id, Number(record(first.result).updatedAt), {
      title: "Draft",
      status: "published",
      state: "two",
    });
    await kept(
      wired,
      ["revisions.saveCopy:pages"],
      id,
      { expectedUpdatedAt: Number(record(second.result).updatedAt) },
      { title: "Draft 2" },
    );
    expect(record((await read(wired, "alice", id)).result).snapshot).toEqual({
      title: "Draft 2",
      status: "published",
      state: "two",
    });
  });

  it("answer no size, which would tell how much the others hold", async () => {
    const wired = await wire();
    const shown = async (state: string) => {
      const { id, updatedAt } = await seed(wired, { title: "Live", status: "published", state });
      const saved = await kept(
        wired,
        ["revisions.saveCopy:pages"],
        id,
        { expectedUpdatedAt: updatedAt },
        { title: "Draft" },
      );
      const copy = await kept(wired, ["revisions.readCopy:pages"], id, {});
      const stale = await kept(wired, ["revisions.saveCopy:pages"], id, { expectedUpdatedAt: 1 }, { title: "Draft" });
      expect(stale).toMatchObject({ status: 409, details: { copy: { snapshot: { title: "Draft" } } } });
      expect(record((await read(wired, "alice", id)).result).bytes).toBeGreaterThan(0);
      return JSON.stringify([saved.result, copy.result, stale.details])
        .replaceAll(id, "id")
        .replaceAll(/At":\d+/g, 'At":0')
        .replaceAll(/"baseRevisionId":"[^"]+"/g, '"baseRevisionId":""');
    };
    const short = await shown("one");
    expect(short).not.toContain("bytes");
    expect(await shown("a state with many more letters")).toBe(short);
  });

  it("are not counted aloud where the copy is over the size limit", async () => {
    const wired = await wire({ workingCopies: ["pages"], maxSnapshotBytes: 80 });
    const { id, updatedAt } = await seed(wired, { title: "Live", status: "published", state: "one" });
    const title = "x".repeat(80);
    const refused = await kept(wired, ["revisions.saveCopy:pages"], id, { expectedUpdatedAt: updatedAt }, { title });
    expect(refused).toMatchObject({
      status: 400,
      error: "revisions/default: the working copy is larger than the 80 bytes allowed, and is not stored",
    });
    expect(refused.details).toEqual({ reason: "tooLarge", maxSnapshotBytes: 80 });
    expect((await save(wired, "alice", id, updatedAt, { title })).details).toMatchObject({
      reason: "tooLarge",
      bytes: 92,
    });
  });

  it("follow the document when the copy moves its base, unless the copy changed them", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired, { title: "Live", status: "published", state: "one" });
    const copy = await save(wired, "alice", id, updatedAt, { title: "Draft", status: "in the copy", state: "one" });
    const rebaseOnto = await change(wired, id, { status: "in the document", state: "in the document" });
    const rebased = await kept(
      wired,
      ["revisions.saveCopy:pages"],
      id,
      { expectedUpdatedAt: Number(record(copy.result).updatedAt), rebaseOnto },
      { title: "Merged" },
    );
    expect(rebased.status).toBe(200);
    expect(record((await read(wired, "alice", id)).result).snapshot).toEqual({
      title: "Merged",
      status: "in the copy",
      state: "in the document",
    });
  });

  it.each([
    ["de", "in the document", []],
    ["en", null, [expect.stringMatching(/"fields":\["state"\]/)]],
  ])(
    "count an empty text of an older release as null, but where null says that there is no translation, in %s",
    async (locale, state, warned) => {
      const lines: string[] = [];
      const types: ContentModel["types"] = {
        pages: { kind: "multi", fields: { ...model.types.pages?.fields, note: { type: "text" } } },
      };
      const wired = await wire({ workingCopies: ["pages"] }, createFakePersistence(), types, {
        ...silentLogger,
        warn: (message, data) => lines.push(`${message} ${JSON.stringify(data)}`),
      });
      const { id, updatedAt } = await seed(
        wired,
        { title: "Live", status: "published", state: "", note: null },
        locale,
      );
      const {
        items: [entry],
      } = expectOk(await wired.db.findMany(ENTRIES, {}));
      expect(entry?.snapshot).toMatchObject({ note: null });
      expectOk(
        await wired.db.updateOne(ENTRIES, entry?.id ?? "", {
          snapshot: { ...record(entry?.snapshot), state: "", note: "" },
        }),
      );
      const copy = await save(
        wired,
        "alice",
        id,
        updatedAt,
        { title: "Draft", status: "published", state: null, note: null },
        undefined,
        locale,
      );
      const rebaseOnto = await change(wired, id, { locale, state: "in the document", note: "in the document" });
      const rebased = await kept(
        wired,
        ["revisions.saveCopy:pages"],
        id,
        { locale, expectedUpdatedAt: Number(record(copy.result).updatedAt), rebaseOnto },
        { title: "Merged" },
      );
      expect(rebased.status).toBe(200);
      expect(record((await read(wired, "alice", id, locale)).result).snapshot).toEqual({
        title: "Merged",
        status: "published",
        state,
        note: "in the document",
      });
      expect(lines).toEqual(warned);
    },
  );

  it("stay as the copy has them where the revision it began from cannot be read, and the log names them", async () => {
    const lines: string[] = [];
    const wired = await wire(
      { workingCopies: ["pages"], maxSnapshotBytes: 100 },
      createFakePersistence(),
      model.types,
      { ...silentLogger, warn: (message, data) => lines.push(`${message} ${JSON.stringify(data)}`) },
    );
    const { id, updatedAt } = await seed(wired, { title: "x".repeat(200), status: "published", state: "one" });
    const copy = await save(wired, "alice", id, updatedAt, { title: "Draft", status: "in the copy", state: "one" });
    const rebaseOnto = await change(wired, id, { title: "Short" });
    lines.length = 0;
    const rebased = await kept(
      wired,
      ["revisions.saveCopy:pages"],
      id,
      { expectedUpdatedAt: Number(record(copy.result).updatedAt), rebaseOnto },
      { title: "Merged" },
    );
    expect(rebased.status).toBe(200);
    expect(record((await read(wired, "alice", id)).result).snapshot).toEqual({
      title: "Merged",
      status: "in the copy",
      state: "one",
    });
    expect(lines).toEqual([expect.stringMatching(/"fields":\["status"\]/)]);
  });

  it("win over the document where both changed them, which the log says with their names and never with a value", async () => {
    const lines: string[] = [];
    const wired = await wire(undefined, createFakePersistence(), model.types, {
      ...silentLogger,
      warn: (message, data) => lines.push(`${message} ${JSON.stringify(data)}`),
    });
    const { id, updatedAt } = await seed(wired, { title: "Live", status: "published", state: "one" });
    const copy = await save(wired, "alice", id, updatedAt, { title: "Draft", status: "in the copy", state: "one" });
    const rebaseOnto = await change(wired, id, { status: "in the document", state: "in the document" });
    expect(
      (
        await kept(
          wired,
          ["revisions.saveCopy:pages"],
          id,
          { expectedUpdatedAt: updatedAt, rebaseOnto },
          { title: "Merged" },
        )
      ).status,
    ).toBe(409);
    expect(lines).toEqual([]);
    const rebased = await kept(
      wired,
      ["revisions.saveCopy:pages"],
      id,
      { expectedUpdatedAt: Number(record(copy.result).updatedAt), rebaseOnto },
      { title: "Merged" },
    );
    expect(lines).toEqual([
      expect.stringMatching(/working copy.*"collection":"pages".*"locale":"de","fields":\["status"\]/),
    ]);
    expect(lines.join()).not.toMatch(/in the (copy|document)"/);
    expect(JSON.stringify(rebased.result)).not.toContain("status");
  });

  it("are told of with the same words in every answer to an applied copy, whatever it holds in them", async () => {
    const steps = [
      "revisions.applyCopy:pages",
      { atomic: ["content.update:pages", "revisions.record:pages", "revisions.dropCopy:pages"] },
      "revisions.reportCopy",
    ];
    const answers: unknown[] = [];
    for (const state of ["one", "two"]) {
      const wired = await wire();
      const { id, updatedAt } = await seed(wired, { title: "Live", status: "published", state: "one" });
      const copy = await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published", state });
      const applied = await kept(wired, steps, id, { expectedUpdatedAt: Number(record(copy.result).updatedAt) });
      expect(applied.status).toBe(200);
      answers.push(record(applied.result)._appliedCopy);
      const own = await seed(wired);
      const whole = await save(wired, "alice", own.id, own.updatedAt, { title: "Draft" });
      const byOwner = await wired.run(["test.as", ...steps], {
        params: { id: own.id },
        query: { locale: "de", expectedUpdatedAt: Number(record(whole.result).updatedAt) },
      });
      expect(byOwner.result).not.toHaveProperty("_appliedCopy");
    }
    expect(answers[0]).toEqual({
      notice: {
        code: "applied-fields",
        message: "The working copy was applied whole, with the fields this account may not see as it holds them.",
      },
    });
    expect(answers[1]).toEqual(answers[0]);
  });

  it("stand in no refusal over a copy or a document that changed", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired, { title: "Live", status: "published", state: "hidden one" });
    const copy = Number(
      record(
        (await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published", state: "hidden two" }))
          .result,
      ).updatedAt,
    );
    const refusals = [
      await kept(wired, ["revisions.saveCopy:pages"], id, { expectedUpdatedAt: updatedAt }, { title: "Late" }),
      await kept(wired, ["revisions.applyCopy:pages"], id, { expectedUpdatedAt: copy + 1 }),
      await kept(wired, ["revisions.dropCopy:pages"], id, { expectedUpdatedAt: copy + 1 }),
      await kept(
        wired,
        [{ atomic: ["revisions.keepLive:pages", "content.update:pages"] }],
        id,
        {},
        { title: "Past the copy" },
      ),
    ];
    await change(wired, id, { title: "Moved on" });
    refusals.push(await kept(wired, ["revisions.applyCopy:pages"], id, { expectedUpdatedAt: copy }));
    for (const [index, refusal] of refusals.entries()) {
      expect(refusal.status, String(index)).toBe(409);
      expect(JSON.stringify(refusal.details), String(index)).not.toMatch(/hidden|published|"state"|"status"/);
    }
    expect(refusals.map(({ details }) => record(details).copy ?? record(details).base ?? null)).toEqual([
      expect.objectContaining({ snapshot: { title: "Draft" } }),
      expect.objectContaining({ snapshot: { title: "Draft" } }),
      expect.objectContaining({ snapshot: { title: "Draft" } }),
      null,
      { title: "Live" },
    ]);
  });
});

describe("revisions/default working copies: save and read", () => {
  it("keeps the edit apart from the document and tells each reader only whether they saved into it", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const saved = await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" });
    expect(saved.status).toBe(200);
    expect(saved.result).toMatchObject({
      documentId: id,
      locale: "de",
      snapshot: { title: "Draft", status: "published" },
      baseUpdatedAt: updatedAt,
      mine: true,
    });
    expect((await wired.content.get("pages", id, { locale: "de", fallback: false })).ok).toBe(true);
    const mine = record((await read(wired, "alice", id)).result);
    const other = record((await read(wired, "bob", id)).result);
    expect(mine.mine).toBe(true);
    expect(other.mine).toBe(false);
    expect(Object.keys(other).sort()).toEqual([
      "baseRevisionId",
      "baseUpdatedAt",
      "bytes",
      "collection",
      "documentId",
      "locale",
      "mine",
      "snapshot",
      "updatedAt",
    ]);
  });

  it("keeps what was typed and says which characters it took away, those no text column holds", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const saved = await save(wired, "alice", id, updatedAt, { title: " Dra\u0000ft\u0007 ", status: "published" });
    expect(saved).toMatchObject({
      status: 200,
      result: {
        snapshot: { title: " Draft\u0007 " },
        _corrected: {
          corrections: [
            { path: "/title", changes: ["control-characters"], removed: ["U+0000"], written: " Draft\u0007 " },
          ],
        },
      },
    });
    expect(record((await read(wired, "alice", id)).result)).toMatchObject({ snapshot: { title: " Draft\u0007 " } });
  });

  it("keeps a value with 512 lists and objects inside each other, and refuses one with more", async () => {
    const lists = (levels: number): unknown => JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`);
    const wired = await wire({ workingCopies: ["pages"] }, createFakePersistence(), {
      pages: {
        kind: "multi",
        fields: {
          title: { type: "text", localized: true },
          status: { type: "text", localized: true },
          body: { type: "json" },
        },
      },
    });
    const { id, updatedAt } = await seed(wired);
    const saved = await save(wired, "alice", id, updatedAt, { title: "Draft", body: lists(512) });
    expect(saved.status).toBe(200);
    for (const levels of [513, 100_000]) {
      const refused = await save(wired, "alice", id, Number(record(saved.result).updatedAt), {
        title: "Later",
        body: lists(levels),
      });
      expect(refused).toMatchObject({
        status: 400,
        details: { reason: "value-too-deep", field: "body", limit: 512 },
        error: expect.stringContaining(
          "revisions/default: the value of pages.body was not stored: more than 512 lists and objects",
        ) as unknown,
      });
    }
    expect(record((await read(wired, "alice", id)).result)).toMatchObject({
      snapshot: { title: "Draft", body: lists(512) },
    });
  });

  it("stores no name and no editor list unless the apply step needs the four-eyes rule", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" });
    const rows = await wired.db.findMany(COPIES, {});
    const row = rows.ok ? rows.value.items[0] : undefined;
    expect(row).toMatchObject({ authorId: "alice", editorIds: null });
    expect(JSON.stringify(row)).not.toContain("authorName");
    const tracked = await wire();
    const second = await seed(tracked);
    await save(
      tracked,
      "alice",
      second.id,
      second.updatedAt,
      { title: "Draft", status: "published" },
      "revisions.saveCopy:pages?distinctEditor=true",
    );
    const trackedRows = await tracked.db.findMany(COPIES, {});
    expect(trackedRows.ok ? trackedRows.value.items[0] : undefined).toMatchObject({ editorIds: ["alice"] });
  });

  it("answers 409 stale with the current copy when the copy was saved again, and with the document's updatedAt when no copy exists", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const none = await save(wired, "alice", id, updatedAt - 1, { title: "X", status: "published" });
    expect(none.status).toBe(409);
    expect(none.details).toMatchObject({ reason: "stale", updatedAt });
    const first = record((await save(wired, "alice", id, updatedAt, { title: "One", status: "published" })).result);
    const lost = await save(wired, "bob", id, updatedAt, { title: "Two", status: "published" });
    expect(lost.status).toBe(409);
    expect(lost.details).toMatchObject({
      reason: "stale",
      updatedAt: first.updatedAt,
      copy: { snapshot: { title: "One" }, mine: false },
    });
    const again = await save(wired, "bob", id, Number(first.updatedAt), { title: "Two", status: "published" });
    expect(again.status).toBe(200);
    expect(record(again.result).mine).toBe(true);
  });

  it("refuses a copy over maxSnapshotBytes and stores nothing", async () => {
    const wired = await wire({ workingCopies: ["pages"], maxSnapshotBytes: 40 });
    const { id, updatedAt } = await seed(wired);
    const refused = await save(wired, "alice", id, updatedAt, { title: "x".repeat(200), status: "published" });
    expect(refused.status).toBe(400);
    expect(refused.details).toMatchObject({ reason: "tooLarge" });
    expect(record((await read(wired, "alice", id)).result ?? {})).toEqual({});
  });

  it("wires only the collections it is configured for", async () => {
    const wired = await wire({ workingCopies: [] });
    expect(() => wired.run(["revisions.readCopy:pages"], { params: { id: "x" } })).toThrow(
      '"pages" has no working copy; list it in workingCopies',
    );
    expect(wired.revisions.copies).toBeNull();
  });
});

describe("revisions/default working copies: apply and drop", () => {
  const apply = (wired: Wired, as: string, id: string, expectedUpdatedAt: number, flag = ""): Promise<RunResult> =>
    wired.run(
      [
        "test.as",
        `revisions.applyCopy:pages${flag}`,
        { atomic: ["content.update:pages", "revisions.dropCopy:pages"] },
        "revisions.record:pages",
      ],
      { params: { id, as }, query: { locale: "de", expectedUpdatedAt } },
    );

  it("puts the copy into the live document, drops it, and records the revision under the person who applied", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).result);
    const applied = await apply(wired, "bob", id, Number(copy.updatedAt));
    expect(applied.status).toBe(200);
    expect(applied.result).toMatchObject({ id, title: "Draft" });
    expect((await read(wired, "alice", id)).result).toBeNull();
    const revisions = await wired.revisions.list("pages", id, "de");
    expect(revisions.ok && revisions.value.items[0]?.author).toEqual({ id: "bob", name: "bob" });
  });

  it("saves a copy with an empty required field of a live page, and keeps it when the page may not take it", async () => {
    const wired = await wire(undefined, undefined, {
      pages: {
        kind: "multi",
        fields: {
          title: { type: "text", localized: true, required: true },
          status: { type: "enum", options: ["draft", "published"], localized: true, required: true },
        },
      },
    });
    const { id, updatedAt } = await seed(wired);
    const saved = await save(wired, "alice", id, updatedAt, { title: "", status: "published" });
    expect(saved.status, saved.error).toBe(200);
    const refused = await wired.run(
      [
        "test.as",
        "revisions.applyCopy:pages",
        {
          atomic: [
            "content.complete:pages?status=published&initial=draft",
            "content.update:pages",
            "revisions.dropCopy:pages",
          ],
        },
      ],
      {
        params: { id, as: "bob" },
        query: { locale: "de", expectedUpdatedAt: Number(record(saved.result).updatedAt) },
      },
    );
    expect(refused).toMatchObject({
      status: 400,
      details: { reason: "incomplete", gaps: [{ locale: "de", paths: ["/title"] }] },
    });
    expect((await read(wired, "alice", id)).result).toMatchObject({ snapshot: { title: "" } });
    const page = await wired.content.get("pages", id, { locale: "de" });
    expect(page.ok && page.value).toMatchObject({ title: "Live", updatedAt });
  });

  it("refuses an apply for a copy that was saved again after the caller read it, with the current copy", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const first = record((await save(wired, "alice", id, updatedAt, { title: "One", status: "published" })).result);
    await save(wired, "alice", id, Number(first.updatedAt), { title: "Two", status: "published" });
    const applied = await apply(wired, "bob", id, Number(first.updatedAt));
    expect(applied.status).toBe(409);
    expect(applied.details).toMatchObject({ reason: "stale", copy: { snapshot: { title: "Two" } } });
    const live = await wired.content.get("pages", id, { locale: "de", fallback: false });
    expect(live.ok && live.value?.title).toBe("Live");
  });

  it("answers 409 stale from the content update when the page changed after the copy began", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).result);
    const changed = await wired.content.update("pages", id, { status: "draft" }, { locale: "de" });
    expect(changed.ok).toBe(true);
    const applied = await apply(wired, "bob", id, Number(copy.updatedAt));
    expect(applied.status).toBe(409);
    expect(applied.details).toMatchObject({ reason: "stale" });
    expect(record((await read(wired, "alice", id)).result).snapshot).toMatchObject({ title: "Draft" });
  });

  it("with distinctEditor refuses everyone who saved into the copy, and lets another person apply", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const track = "revisions.saveCopy:pages?distinctEditor=true";
    const one = record(
      (await save(wired, "alice", id, updatedAt, { title: "One", status: "published" }, track)).result,
    );
    const two = record(
      (await save(wired, "bob", id, Number(one.updatedAt), { title: "Two", status: "published" }, track)).result,
    );
    for (const who of ["alice", "bob"]) {
      const refused = await apply(wired, who, id, Number(two.updatedAt), "?distinctEditor=true");
      expect(refused.status, who).toBe(409);
      expect(refused.details, who).toMatchObject({ reason: "sameActor" });
    }
    expect((await apply(wired, "carol", id, Number(two.updatedAt), "?distinctEditor=true")).status).toBe(200);
  });

  it("drops only the state the apply read, so a copy saved in between survives", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).result);
    const racing: Step = async (ctx) => {
      await save(wired, "alice", id, Number(copy.updatedAt), { title: "Later", status: "published" });
      return ok(ctx);
    };
    const raced = await runPipeline(
      definePipeline({
        name: "test",
        steps: [
          "test.as",
          "revisions.applyCopy:pages",
          "test.race",
          { atomic: ["content.update:pages", "revisions.dropCopy:pages"] },
        ],
      }),
      { params: { id, as: "bob" }, query: { locale: "de", expectedUpdatedAt: Number(copy.updatedAt) } },
      {
        modules: [
          { module, instance: wired.revisions },
          { module: contentModule, instance: { ...wired.content, maxLimit: 200 } },
        ],
        steps: { ...helpers, "test.race": racing },
        writes: { "test.as": ["identity"], "test.race": [] },
        atomicScope: wired.db.scope.bind(wired.db),
      },
    );
    expect(raced.status).toBe(409);
    expect(record((await read(wired, "alice", id)).result).snapshot).toMatchObject({ title: "Later" });
  });

  it("discards the copy the caller read and refuses to discard one saved again", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).result);
    const discard = (expected: number) =>
      wired.run(["test.as", "revisions.dropCopy:pages"], {
        params: { id, as: "alice" },
        query: { locale: "de", expectedUpdatedAt: expected },
      });
    expect((await discard(Number(copy.updatedAt) - 1)).status).toBe(409);
    expect((await discard(Number(copy.updatedAt))).status).toBe(200);
    expect((await read(wired, "alice", id)).result).toBeNull();
  });

  it.each([{}, { copyUpdatedAt: "current" }])(
    "refuses a discard that names no version in expectedUpdatedAt and deletes nothing: %o",
    async (extra) => {
      const wired = await wire();
      const { id, updatedAt } = await seed(wired);
      const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).result);
      const query = { locale: "de", ...("copyUpdatedAt" in extra ? { copyUpdatedAt: copy.updatedAt } : {}) };
      const refused = await wired.run(["test.as", "revisions.dropCopy:pages"], { params: { id, as: "alice" }, query });
      expect(refused.status).toBe(400);
      expect((await read(wired, "alice", id)).result).not.toBeNull();
    },
  );
});

describe("revisions/default working copies: absorb", () => {
  const steps = ["revisions.keepLive:pages", "content.update:pages", "revisions.dropCopy:pages?absorb=true"];
  const group = { atomic: steps };

  async function offline(db = createFakePersistence()): Promise<{ wired: Wired; id: string; copyAt: number }> {
    const wired = await wire({ workingCopies: ["pages"] }, db);
    const { id, updatedAt } = await seed(wired, { title: "Stored", status: "draft" });
    const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "draft" })).result);
    return { wired, id, copyAt: Number(copy.updatedAt) };
  }

  const write = (
    wired: Wired,
    id: string,
    fields: Record<string, unknown>,
    named?: unknown,
    pipeline: Array<string | { atomic: string[] }> = [group, "revisions.record:pages"],
    locale = "de",
  ): Promise<RunResult> => {
    const query = { locale, ...(named === undefined ? {} : { copyUpdatedAt: named }) };
    return wired.run(pipeline, { params: { id }, query, body: fields, payload: { ...query, ...fields } });
  };
  const kept = async (wired: Wired, id: string): Promise<boolean> => (await read(wired, "alice", id)).result !== null;
  const title = async (wired: Wired, id: string): Promise<unknown> => {
    const found = await wired.content.get("pages", id, { locale: "de", fallback: false });
    return found.ok ? found.value?.title : undefined;
  };

  it("drops the copy a content write names in its stored version, and keeps the name of it out of the document and the revision", async () => {
    const { wired, id, copyAt } = await offline();
    const saved = await write(wired, id, { title: "Loaded" }, String(copyAt));
    expect(saved.status).toBe(200);
    expect(record(saved.result)).not.toHaveProperty("_workingCopy");
    expect(await kept(wired, id)).toBe(false);
    const found = await wired.content.get("pages", id, { locale: "de", fallback: false });
    expect(found.ok && found.value).not.toHaveProperty("copyUpdatedAt");
    const revisions = await wired.revisions.list("pages", id, "de");
    const head = revisions.ok ? revisions.value.items[0] : undefined;
    const revision = await wired.revisions.read("pages", id, head?.id ?? "");
    expect(revision.ok && revision.value?.snapshot).toMatchObject({ title: "Loaded" });
    expect(revision.ok && revision.value?.snapshot).not.toHaveProperty("copyUpdatedAt");
  });

  it("saves the entry and keeps a copy that was saved again after the named version", async () => {
    const { wired, id, copyAt } = await offline();
    await save(wired, "bob", id, copyAt, { title: "Newer", status: "draft" });
    const saved = await write(wired, id, { title: "Loaded" }, copyAt);
    expect(saved.status).toBe(200);
    expect(saved.result).toMatchObject({ title: "Loaded", _workingCopy: true });
    expect(record((await read(wired, "alice", id)).result).snapshot).toMatchObject({ title: "Newer" });
  });

  it.each([{ title: "Saved" }, { title: "Saved", status: "published" }, {}])(
    "keeps the copy on a write that names no version: %o",
    async (fields) => {
      const { wired, id } = await offline();
      const saved = await write(wired, id, fields);
      expect(saved.status).toBe(200);
      expect(saved.result).toMatchObject({ _workingCopy: true });
      expect(await kept(wired, id)).toBe(true);
    },
  );

  it.each(["published", "draft"])(
    "keeps the copy when a write sets the status alone to %s, also with the version named",
    async (status) => {
      for (const named of [false, true]) {
        const { wired, id, copyAt } = await offline();
        const saved = await write(wired, id, { status }, named ? copyAt : undefined);
        expect(saved.status).toBe(200);
        expect(saved.result).toMatchObject({ _workingCopy: true });
        expect(await kept(wired, id)).toBe(true);
      }
    },
  );

  it("keeps the copy when the status comes by the query", async () => {
    const { wired, id, copyAt } = await offline();
    const query = { locale: "de", status: "published", copyUpdatedAt: copyAt };
    const run = await wired.run(["revisions.dropCopy:pages?absorb=true"], {
      params: { id },
      query,
      body: {},
      payload: query,
    });
    expect(run.status).toBe(200);
    expect(await kept(wired, id)).toBe(true);
  });

  it("says nothing of a copy where none ever existed", async () => {
    const wired = await wire();
    const { id } = await seed(wired, { title: "Stored", status: "draft" });
    for (const fields of [{ title: "Saved" }, { status: "published" }]) {
      const saved = await write(wired, id, { ...fields }, undefined, [group]);
      expect(saved.status).toBe(200);
      expect(record(saved.result)).not.toHaveProperty("_workingCopy");
    }
  });

  it("drops and marks the copy of the written locale only", async () => {
    const { wired, id, copyAt } = await offline();
    expect(
      (
        await write(
          wired,
          id,
          { title: "English", status: "draft" },
          undefined,
          [{ atomic: ["content.update:pages"] }],
          "en",
        )
      ).status,
    ).toBe(200);
    const found = await wired.content.get("pages", id, { locale: "en", fallback: false });
    const english = await wired.run(["test.as", "revisions.saveCopy:pages"], {
      params: { id, as: "alice" },
      query: { locale: "en", expectedUpdatedAt: found.ok ? found.value?.updatedAt : 0 },
      body: { title: "English draft" },
      payload: { locale: "en", title: "English draft" },
    });
    expect(english.status).toBe(200);
    const wrong = await write(wired, id, { title: "Loaded" }, copyAt, [group], "en");
    expect(wrong.result).toMatchObject({ _workingCopy: true });
    const saved = await write(wired, id, { title: "Loaded" }, record(english.result).updatedAt, [group], "en");
    expect(record(saved.result)).not.toHaveProperty("_workingCopy");
    expect(await kept(wired, id)).toBe(true);
    expect(
      (await wired.run(["revisions.readCopy:pages"], { params: { id }, query: { locale: "en" } })).result,
    ).toBeNull();
  });

  it.each(["abc", "-1", "1.5", ""])(
    "refuses the version %j before anything is written, with and without an atomic group",
    async (named) => {
      for (const pipeline of [[group], steps]) {
        const { wired, id } = await offline();
        const refused = await write(wired, id, { title: "Loaded" }, named, pipeline);
        expect(refused.status).toBe(400);
        expect(await title(wired, id)).toBe("Stored");
        expect(await kept(wired, id)).toBe(true);
      }
    },
  );

  it("drops the copy when a save names the entry's state and the copy's", async () => {
    const { wired, id, copyAt } = await offline();
    const stored = await wired.content.get("pages", id, { locale: "de", fallback: false });
    const query = { locale: "de", expectedUpdatedAt: stored.ok ? stored.value?.updatedAt : 0, copyUpdatedAt: copyAt };
    const saved = await wired.run([group], {
      params: { id },
      query,
      body: { title: "Loaded" },
      payload: { ...query, title: "Loaded" },
    });
    expect(saved.status).toBe(200);
    expect(record(saved.result)).not.toHaveProperty("_workingCopy");
    expect(await kept(wired, id)).toBe(false);
  });

  it("keeps the mark of a remaining copy out of the document and the revision", async () => {
    const { wired, id } = await offline();
    const saved = await write(wired, id, { title: "Saved" });
    expect(saved.result).toMatchObject({ _workingCopy: true });
    const found = await wired.content.get("pages", id, { locale: "de", fallback: false });
    expect(found.ok && found.value).not.toHaveProperty("_workingCopy");
    const revisions = await wired.revisions.list("pages", id, "de");
    const revision = await wired.revisions.read(
      "pages",
      id,
      (revisions.ok ? revisions.value.items[0]?.id : undefined) ?? "",
    );
    expect(revision.ok && revision.value?.snapshot).toMatchObject({ title: "Saved" });
    expect(revision.ok && revision.value?.snapshot).not.toHaveProperty("_workingCopy");
  });

  it("keeps the copy when the status is in the payload alone, or comes with expectedUpdatedAt", async () => {
    const { wired, id, copyAt } = await offline();
    const dropStep = ["revisions.dropCopy:pages?absorb=true"];
    const query = { copyUpdatedAt: copyAt, locale: "de" };
    expect(
      (await wired.run(dropStep, { params: { id }, query, body: {}, payload: { ...query, status: "published" } }))
        .status,
    ).toBe(200);
    expect(await kept(wired, id)).toBe(true);
    const both = { ...query, expectedUpdatedAt: 1 };
    expect(
      (
        await wired.run(dropStep, {
          params: { id },
          query: both,
          body: { status: "published" },
          payload: { ...both, status: "published" },
        })
      ).status,
    ).toBe(200);
    expect(await kept(wired, id)).toBe(true);
  });

  it("describes expectedUpdatedAt of an update route as the entry's version and copyUpdatedAt as the copy's", async () => {
    const wired = await wire();
    if (!module.describe || !contentModule.describe) throw new Error("both modules describe their steps");
    const own = module.describe(wired.revisions);
    const update = contentModule.describe({ ...wired.content, maxLimit: 200 }).update("pages");
    const merged = Object.assign(
      {},
      own.keepLive("pages").query,
      update.query,
      own.dropCopy("pages?absorb=true").query,
    );
    expect(merged.expectedUpdatedAt).toEqual(update.query?.expectedUpdatedAt);
    expect(merged.copyUpdatedAt).toEqual(own.dropCopy("pages?absorb=true").query?.copyUpdatedAt);
    expect(merged.copyUpdatedAt).toBeDefined();
  });

  it("rolls the content write back when the copy cannot be dropped", async () => {
    const db = createFakePersistence();
    const remove = db.deleteMany.bind(db);
    db.deleteMany = async (collection, filter) =>
      collection === COPIES ? err(failure("TRANSIENT", "storage is down")) : remove(collection, filter);
    const { wired, id, copyAt } = await offline(db);
    const failed = await write(wired, id, { title: "Loaded" }, copyAt);
    expect(failed.status).toBe(503);
    expect(await title(wired, id)).toBe("Stored");
    expect(await kept(wired, id)).toBe(true);
  });
});

describe("revisions/default working copies: the base of a copy", () => {
  const readBase = (wired: Wired, id: string, base: unknown): Promise<RunResult> =>
    wired.run(["revisions.readCopy:pages"], { params: { id }, query: { locale: "de", base } });

  async function copied(): Promise<{ wired: Wired; id: string }> {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" });
    expect((await wired.content.update("pages", id, { title: "Elsewhere" }, { locale: "de" })).ok).toBe(true);
    return { wired, id };
  }

  it("answers the content the copy started from, to a run without any right to the history", async () => {
    const { wired, id } = await copied();
    const found = record((await readBase(wired, id, "true")).result);
    expect(found.base).toEqual({ title: "Live", status: "published", state: null });
    expect(found.snapshot).toMatchObject({ title: "Draft" });
  });

  it("answers a null base when the revision is pruned", async () => {
    const { wired, id } = await copied();
    await wired.db.deleteMany(ENTRIES, {});
    expect(record((await readBase(wired, id, "true")).result).base).toBeNull();
  });

  it("answers a null base when the revision it started from was too large to keep its content", async () => {
    const wired = await wire({ workingCopies: ["pages"], maxSnapshotBytes: 100 });
    const { id, updatedAt } = await seed(wired, { title: "x".repeat(200), status: "published" });
    expect((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).status).toBe(200);
    expect(record((await readBase(wired, id, "true")).result).base).toBeNull();
  });

  it("leaves the base out unless it is asked for, and answers null where there is no copy", async () => {
    const { wired, id } = await copied();
    expect(record((await readBase(wired, id, "false")).result)).not.toHaveProperty("base");
    expect(record((await read(wired, "alice", id)).result)).not.toHaveProperty("base");
    const other = await seed(wired);
    expect((await readBase(wired, other.id, "true")).result).toBeNull();
    expect((await readBase(wired, id, "yes")).status).toBe(400);
  });
});

describe("revisions/default working copies: withdraw and republish", () => {
  const group = {
    atomic: ["revisions.keepLive:pages", "content.update:pages", "revisions.dropCopy:pages?absorb=true"],
  };
  const update = (wired: Wired, id: string, fields: Record<string, unknown>): Promise<RunResult> =>
    wired.run([group, "revisions.record:pages"], {
      params: { id },
      query: { locale: "de" },
      body: fields,
      payload: { locale: "de", ...fields },
    });
  const apply = (wired: Wired, id: string, expectedUpdatedAt: number): Promise<RunResult> =>
    wired.run(
      [
        "test.as",
        "revisions.applyCopy:pages",
        { atomic: ["content.update:pages", "revisions.dropCopy:pages"] },
        "revisions.record:pages",
      ],
      { params: { id, as: "bob" }, query: { locale: "de", expectedUpdatedAt } },
    );
  const page = async (wired: Wired, id: string): Promise<Record<string, unknown>> => {
    const found = await wired.content.get("pages", id, { locale: "de", fallback: false });
    return record(found.ok ? found.value : null);
  };

  it.each([
    { statusField: "status", live: "published", offline: "draft" },
    { statusField: "state", live: "on", offline: "off" },
  ])(
    "keeps the copy through both changes of $statusField, and it applies after a rebase",
    async ({ statusField, live, offline }) => {
      const wired = await wire({ workingCopies: ["pages"], statusField, liveStatuses: [live] });
      const { id, updatedAt } = await seed(wired, { title: "Live", [statusField]: live });
      const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", [statusField]: live })).result);
      for (const status of [offline, live]) {
        expect((await update(wired, id, { [statusField]: status })).status).toBe(200);
        expect((await read(wired, "alice", id)).result).not.toBeNull();
      }
      const refused = await apply(wired, id, Number(copy.updatedAt));
      expect(refused.status).toBe(409);
      expect(refused.details).toMatchObject({ reason: "stale", pageChanged: true, base: { title: "Live" } });
      const query = { locale: "de", expectedUpdatedAt: copy.updatedAt, rebaseOnto: (await page(wired, id)).updatedAt };
      const merged = { title: "Merged", [statusField]: live };
      const rebased = await wired.run(["test.as", "revisions.saveCopy:pages"], {
        params: { id, as: "alice" },
        query,
        body: merged,
        payload: { ...query, ...merged },
      });
      expect(rebased.status).toBe(200);
      expect((await apply(wired, id, Number(record(rebased.result).updatedAt))).status).toBe(200);
      expect(await page(wired, id)).toMatchObject(merged);
      expect((await read(wired, "alice", id)).result).toBeNull();
    },
  );

  it("keeps the copy on an empty write", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired, { title: "Offline", status: "draft" });
    await save(wired, "alice", id, updatedAt, { title: "Draft", status: "draft" });
    expect((await update(wired, id, {})).status).toBe(200);
    expect((await read(wired, "alice", id)).result).not.toBeNull();
  });
});

describe("revisions/default working copies: rebase", () => {
  const apply = (wired: Wired, as: string, id: string, expectedUpdatedAt: number): Promise<RunResult> =>
    wired.run(
      [
        "test.as",
        "revisions.applyCopy:pages",
        { atomic: ["content.update:pages", "revisions.dropCopy:pages"] },
        "revisions.record:pages",
      ],
      { params: { id, as }, query: { locale: "de", expectedUpdatedAt } },
    );

  async function changedPage(): Promise<{ wired: Wired; id: string; copyAt: number; pageAt: number }> {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).result);
    const changed = await wired.content.update("pages", id, { title: "Elsewhere" }, { locale: "de" });
    expect(changed.ok).toBe(true);
    const pageAt = Number(
      record(
        await wired.content.get("pages", id, { locale: "de", fallback: false }).then((r) => (r.ok ? r.value : null)),
      ).updatedAt,
    );
    return { wired, id, copyAt: Number(copy.updatedAt), pageAt };
  }

  it("moves the base of a copy to the page it was merged against, so the next apply goes through", async () => {
    const { wired, id, copyAt, pageAt } = await changedPage();
    expect((await apply(wired, "bob", id, copyAt)).status).toBe(409);
    const rebased = await wired.run(["test.as", "revisions.saveCopy:pages"], {
      params: { id, as: "alice" },
      query: { locale: "de", expectedUpdatedAt: copyAt, rebaseOnto: pageAt },
      body: { title: "Merged", status: "published" },
      payload: { locale: "de", title: "Merged", status: "published" },
    });
    expect(rebased.status).toBe(200);
    const copy = record(rebased.result);
    expect(copy).toMatchObject({ baseUpdatedAt: pageAt });
    expect(Number(copy.updatedAt)).toBeGreaterThan(copyAt);
    expect((await apply(wired, "bob", id, Number(copy.updatedAt))).status).toBe(200);
  });

  it("refuses an apply to a changed page with the snapshot the copy started from", async () => {
    const { wired, id, copyAt, pageAt } = await changedPage();
    const refused = await apply(wired, "bob", id, copyAt);
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({
      reason: "stale",
      pageChanged: true,
      updatedAt: pageAt,
      base: { title: "Live" },
    });
    expect(refused.details).not.toHaveProperty("copy");
  });

  it("answers without a base when the revision the copy started from is gone", async () => {
    const { wired, id, copyAt } = await changedPage();
    await wired.db.deleteMany(ENTRIES, {});
    const refused = await apply(wired, "bob", id, copyAt);
    expect(refused.details).toMatchObject({ pageChanged: true, base: null });
  });

  it("keeps the base on an ordinary save and still checks the copy's updatedAt on a rebase", async () => {
    const { wired, id, copyAt, pageAt } = await changedPage();
    const plain = record((await save(wired, "alice", id, copyAt, { title: "Again", status: "published" })).result);
    expect(Number(plain.baseUpdatedAt)).toBeLessThan(pageAt);
    const late = await wired.run(["test.as", "revisions.saveCopy:pages"], {
      params: { id, as: "alice" },
      query: { locale: "de", expectedUpdatedAt: copyAt, rebaseOnto: pageAt },
      body: { title: "Late" },
      payload: { locale: "de", title: "Late" },
    });
    expect(late.status).toBe(409);
  });

  it("refuses a rebase onto a page that changed again meanwhile", async () => {
    const { wired, id, copyAt, pageAt } = await changedPage();
    await wired.content.update("pages", id, { title: "Elsewhere again" }, { locale: "de" });
    const refused = await wired.run(["test.as", "revisions.saveCopy:pages"], {
      params: { id, as: "alice" },
      query: { locale: "de", expectedUpdatedAt: copyAt, rebaseOnto: pageAt },
      body: { title: "Merged" },
      payload: { locale: "de", title: "Merged" },
    });
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({ reason: "stale" });
  });
});

describe("revisions/default working copies: removal and reassignment", () => {
  it("drops the copies of a removed document, and of a removed translation only in that locale", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" });
    expect(
      (await wired.run(["revisions.removeTranslation:pages"], { params: { id }, query: { locale: "en" } })).status,
    ).toBe(200);
    expect((await read(wired, "alice", id)).result).not.toBeNull();
    expect(
      (await wired.run(["revisions.removeTranslation:pages"], { params: { id }, query: { locale: "de" } })).status,
    ).toBe(200);
    expect((await read(wired, "alice", id)).result).toBeNull();
    const second = await seed(wired);
    await save(wired, "alice", second.id, second.updatedAt, { title: "Draft", status: "published" });
    expect((await wired.run(["revisions.remove:pages"], { params: { id: second.id } })).status).toBe(200);
    expect((await read(wired, "alice", second.id)).result).toBeNull();
  });

  it("moves a copy's author and editors to the verified user, or clears them", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const track = "revisions.saveCopy:pages?distinctEditor=true";
    const one = record(
      (await save(wired, "alice", id, updatedAt, { title: "One", status: "published" }, track)).result,
    );
    await save(wired, "bob", id, Number(one.updatedAt), { title: "Two", status: "published" }, track);
    expect((await wired.revisions.reassignAuthor("bob", { id: "carol", name: "carol" })).ok).toBe(true);
    const rows = await wired.db.findMany(COPIES, {});
    expect(rows.ok && rows.value.items[0]).toMatchObject({ authorId: "carol", editorIds: ["alice", "carol"] });
    expect((await wired.revisions.reassignAuthor("alice", null)).ok).toBe(true);
    const cleared = await wired.db.findMany(COPIES, {});
    expect(cleared.ok && cleared.value.items[0]).toMatchObject({ editorIds: ["carol"] });
  });
});

describe("revisions/default working copies: finding pending copies", () => {
  it("marks the listed items that have a copy and pages the copies on their own", async () => {
    const wired = await wire();
    const first = await seed(wired);
    const second = await seed(wired, { title: "Other", status: "published" });
    await seed(wired, { title: "Third", status: "published" });
    await save(wired, "alice", first.id, first.updatedAt, { title: "A", status: "published" });
    await save(wired, "alice", second.id, second.updatedAt, { title: "B", status: "published" });
    const listed = await wired.run(["content.list:pages", "revisions.markCopies:pages"], {
      query: { locale: "de" },
      payload: { locale: "de" },
    });
    const items = boundaryCast<Array<{ id: string; _workingCopy?: boolean }>>(record(listed.result).items, "json");
    expect(
      items
        .filter((item) => item._workingCopy === true)
        .map((item) => item.id)
        .sort(),
    ).toEqual([first.id, second.id].sort());
    const page = await wired.run(["revisions.listCopies:pages"], {
      query: { locale: "de", limit: 1, offset: 1 },
      payload: { locale: "de", limit: 1, offset: 1 },
    });
    expect(page.status).toBe(200);
    expect(record(page.result).total).toBe(2);
    expect(boundaryCast<unknown[]>(record(page.result).items, "json")).toHaveLength(1);
    expect(record(boundaryCast<unknown[]>(record(page.result).items, "json")[0])).toMatchObject({
      _workingCopy: true,
      id: first.id,
    });
  });
});

describe("revisions/default working copies: keepLive per write path", () => {
  const keep = (
    wired: Wired,
    id: string,
    fields: Record<string, unknown>,
    steps = "revisions.keepLive:pages",
    locale = "de",
  ): Promise<RunResult> =>
    wired.run([steps], { params: { id }, query: { locale }, body: fields, payload: { locale, ...fields } });

  it("refuses a content write to a live locale and lets a status-only change to a value that is not live through", async () => {
    const wired = await wire();
    const { id } = await seed(wired);
    const refused = await keep(wired, id, { title: "Changed" });
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({ reason: "workingCopy" });
    expect((await keep(wired, id, { status: "published" })).status).toBe(409);
    expect((await keep(wired, id, { status: "draft" })).status).toBe(200);
    expect((await keep(wired, id, { status: "draft", title: "Changed" })).status).toBe(409);
  });

  it("lets an offline locale and a locale that holds nothing be written", async () => {
    const wired = await wire();
    const { id } = await seed(wired, { title: "Offline", status: "draft" });
    expect((await keep(wired, id, { title: "Changed" })).status).toBe(200);
    const live = await seed(wired);
    expect((await keep(wired, live.id, { title: "English" }, "revisions.keepLive:pages", "en")).status).toBe(200);
  });

  it("import passes: the import overwrites a live locale and the copy left behind meets the conflict check at apply", async () => {
    const wired = await wire();
    const { id, updatedAt } = await seed(wired);
    const copy = record((await save(wired, "alice", id, updatedAt, { title: "Draft", status: "published" })).result);
    expect((await keep(wired, id, { title: "Imported" }, "revisions.keepLive:pages?origin=import")).status).toBe(200);
    expect((await wired.content.update("pages", id, { title: "Imported" }, { locale: "de" })).ok).toBe(true);
    const applied = await wired.run(["test.as", "revisions.applyCopy:pages", "content.update:pages"], {
      params: { id, as: "bob" },
      query: { locale: "de", expectedUpdatedAt: Number(copy.updatedAt) },
    });
    expect(applied.status).toBe(409);
    expect(applied.details).toMatchObject({ reason: "stale" });
  });

  it("a restore from the trash writes only a locale that is not stored, which keepLive lets through; a stored live locale is refused like any write", async () => {
    const wired = await wire();
    const { id } = await seed(wired);
    expect((await keep(wired, id, { title: "Back" }, "revisions.keepLive:pages", "en")).status).toBe(200);
    expect((await keep(wired, id, { title: "Back" })).status).toBe(409);
  });

  it("a restore of a revision, with or without the migration step before it, is refused on a live locale", async () => {
    const wired = await wire();
    const { id } = await seed(wired);
    const revisions = await wired.revisions.list("pages", id, "de");
    const revisionId = revisions.ok ? (revisions.value.items[0]?.id ?? "") : "";
    const restored = await wired.run(["revisions.restore:pages", "revisions.keepLive:pages", "content.update:pages"], {
      params: { id, revisionId },
      query: { locale: "de" },
    });
    expect(restored.status).toBe(409);
    expect(restored.details).toMatchObject({ reason: "workingCopy" });
  });

  it("a scheduled or manual transition changes the status through the workflow module, which is no content write and so needs no keepLive", () => {
    const manifest = manifestOf([
      {
        name: "runScheduledPageTransition",
        steps: [
          {
            name: "workflow.applyScheduled",
            module: "workflow/default",
            spec: "workflow.applyScheduled:pages",
            writes: ["result"],
            effect: "write",
          },
        ],
      },
    ]);
    expect(workingCopyProblems(manifest, ["pages"])).toEqual([]);
  });
});

function manifestOf(
  pipelines: Array<{
    name: string;
    steps: Array<{
      name: string;
      module: string;
      spec: string;
      writes: string[];
      effect?: "write" | "read";
      input?: boolean;
      atomic?: number;
    }>;
  }>,
): Manifest {
  return boundaryCast<Manifest>(
    {
      modules: [
        { name: "content/default", provides: ["content@1"] },
        { name: "workflow/default", provides: ["workflow@1"] },
        { name: "revisions/default", provides: ["revisions@1"] },
      ],
      pipelines: pipelines.map((pipeline) => ({
        name: pipeline.name,
        steps: pipeline.steps.map((step) => ({
          name: step.name,
          module: step.module,
          spec: step.spec,
          ...(step.atomic === undefined ? {} : { atomic: step.atomic }),
          description: {
            writes: step.writes,
            effect: step.effect ?? "write",
            ...(step.input === true ? { input: { type: "object" } } : {}),
            errors: step.input === true ? { 409: "stale" } : {},
          },
        })),
      })),
    },
    "host",
  );
}

const write = (name: string, spec: string, atomic?: number) => ({
  name,
  module: "content/default",
  spec,
  writes: ["result"],
  input: true,
  ...(atomic === undefined ? {} : { atomic }),
});
const keepLive = (spec: string, atomic?: number) => ({
  name: "revisions.keepLive",
  module: "revisions/default",
  spec,
  writes: [],
  effect: "read" as const,
  ...(atomic === undefined ? {} : { atomic }),
});

describe("revisions/default working copies: boot check", () => {
  it("names a pipeline that updates a listed collection without keepLive in front of the write, in the same atomic group", () => {
    const manifest = manifestOf([
      { name: "updatePage", steps: [write("content.update", "content.update:pages")] },
      {
        name: "savePage",
        steps: [keepLive("revisions.keepLive:pages"), write("content.update", "content.update:pages", 1)],
      },
      {
        name: "setPage",
        steps: [keepLive("revisions.keepLive:pages", 1), write("content.set", "content.set:pages", 1)],
      },
    ]);
    const problems = workingCopyProblems(manifest, ["pages"]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('pipeline "updatePage"');
    expect(problems[1]).toContain('pipeline "savePage"');
    expect(problems[1]).toContain("same atomic group");
  });

  it("exempts the apply pipeline, creates, imports that pass keepLive, other collections and an unlisted collection", () => {
    const manifest = manifestOf([
      {
        name: "applyPageWorkingCopy",
        steps: [
          {
            name: "revisions.applyCopy",
            module: "revisions/default",
            spec: "revisions.applyCopy:pages",
            writes: ["body"],
            effect: "read",
          },
          write("content.update", "content.update:pages"),
        ],
      },
      {
        name: "createPage",
        steps: [
          write("content.create", "content.create:pages"),
          write("content.createWithId", "content.createWithId:pages"),
        ],
      },
      {
        name: "importPage",
        steps: [
          keepLive("revisions.keepLive:pages?origin=import"),
          write("content.update", "content.update:pages?origin=import"),
        ],
      },
      { name: "updateNote", steps: [write("content.update", "content.update:notes")] },
    ]);
    expect(workingCopyProblems(manifest, ["pages"])).toEqual([]);
    expect(workingCopyProblems(manifest, [])).toEqual([]);
  });
});

describe("revisions/default working copies: switched off", () => {
  it("keeps an empty table and wires no steps while workingCopies is empty", async () => {
    const wired = await wire({});
    expect(wired.revisions.copies).toBeNull();
    const count = await wired.db.count(COPIES, {});
    expect(count.ok && count.value).toBe(0);
  });

  it("warns with the count when copies are stored and the option is off, and still drops them with their document", async () => {
    const db = createFakePersistence();
    const first = await wire({ workingCopies: ["pages"] }, db);
    const { id, updatedAt } = await seed(first);
    await save(first, "alice", id, updatedAt, { title: "Draft", status: "published" });
    const warnings: string[] = [];
    const logger = { ...silentLogger, warn: (message: string) => void warnings.push(message) };
    const content = await createContentDefault({ ...model, types: model.types }, db);
    const off = boundaryCast<Instance>(
      await module.setup(configSchema.parse({}), {
        ...depsWith(
          new Map<string, unknown>([
            [PERSISTENCE.name, db],
            [CONTENT.name, content],
          ]),
        ),
        logger,
      }),
      "host",
    );
    expect(warnings[0]).toContain("1 working copy is stored but workingCopies is off");
    expect((await off.remove("pages", id)).ok).toBe(true);
    expect(await db.count(COPIES, {})).toMatchObject({ value: 0 });
  });
});

describe("revisions/default working copies: step schemas", () => {
  function undeclared(schema: unknown, path: string): string[] {
    if (typeof schema !== "object" || schema === null) return [];
    const record = boundaryCast<Record<string, unknown>>(schema, "json");
    const found = record.properties !== undefined && record.required === undefined ? [path] : [];
    return [...found, ...Object.entries(record).flatMap(([key, value]) => undeclared(value, `${path}.${key}`))];
  }

  it("declares required next to the properties of every output a step adds to a result", async () => {
    const wired = await wire({ workingCopies: ["pages"] });
    const steps: Record<string, unknown> = module.describe?.(wired.revisions) ?? {};
    expect(Object.keys(steps)).toContain("markCopies");
    const copySteps = ["saveCopy", "readCopy", "applyCopy", "dropCopy", "keepLive", "markCopies", "listCopies"];
    for (const name of copySteps) {
      const factory = boundaryCast<(arg: string) => Record<string, unknown>>(steps[name], "json");
      const described = factory("pages");
      expect(undeclared(described.output, `${name}.output`)).toEqual([]);
      expect(undeclared(described.extendsOutput, `${name}.extendsOutput`)).toEqual([]);
    }
  });
});

describe("revisions/default working copies: over the size limit", () => {
  it("names both sizes in the answer and the setting only in the hint", async () => {
    const copies = await createCopies(createFakePersistence(), 40, () => 1);
    const error = expectErr(
      await copies.save({
        collection: "pages",
        documentId: "a",
        locale: "de",
        fields: { title: "x".repeat(60) },
        expectedUpdatedAt: 1,
        documentUpdatedAt: 1,
        headRevisionId: null,
        actorId: null,
        trackEditors: false,
        documentStillThere: async () => ok(true),
      }),
      "VALIDATION",
    );
    expect(error.message).toBe(
      "revisions/default: the working copy has 72 bytes, more than the 40 allowed, and is not stored",
    );
    expect(error.hint).toBe("raise maxSnapshotBytes of revisions/default");
    expect(error.details).toEqual({ reason: "tooLarge", bytes: 72, maxSnapshotBytes: 40 });
  });
});

describe("revisions/default working copies: a save beside a removal", () => {
  it("keeps no copy when the page is removed while its first copy is saved", async () => {
    const db = createFakePersistence();
    const page = { id: "", updatedAt: 0 };
    let due = false;
    const createOne = async (collection: string, row: Record<string, unknown>) => {
      if (collection === COPIES && due) {
        due = false;
        const removed = await wired.run([{ atomic: ["content.remove:pages", "revisions.remove:pages"] }], {
          params: { id: page.id },
        });
        expect(removed.status).toBe(200);
      }
      return db.createOne(collection, row);
    };
    const wired = await wire(undefined, { ...db, createOne: boundaryCast<typeof db.createOne>(createOne, "host") });
    Object.assign(page, await seed(wired));
    due = true;
    const saved = await save(wired, "alice", page.id, page.updatedAt, { title: "Edit" });
    expect(saved.status).toBe(404);
    expect((await read(wired, "alice", page.id)).result).toBeNull();
    expect(expectOk(await wired.db.count(COPIES, {}))).toBe(0);
  });

  it("takes a first copy back when the page cannot be read behind it", async () => {
    const db = createFakePersistence();
    const copies = await createCopies(db, 1000, () => 1);
    const error = expectErr(
      await copies.save({
        collection: "pages",
        documentId: "a",
        locale: "de",
        fields: { title: "Edit" },
        expectedUpdatedAt: 1,
        documentUpdatedAt: 1,
        headRevisionId: null,
        actorId: null,
        trackEditors: false,
        documentStillThere: async () => err(failure("TRANSIENT", "the store is busy")),
      }),
      "TRANSIENT",
    );
    expect(error.message).toBe("the store is busy");
    expect(expectOk(await db.count(COPIES, {}))).toBe(0);
  });
});
