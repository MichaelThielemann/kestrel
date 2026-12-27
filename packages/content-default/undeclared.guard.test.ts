import { beforeEach, describe, expect, it } from "vitest";
import "@michaelthielemann/kestrel-contracts/keptFields";
import "@michaelthielemann/kestrel-contracts/importGaps";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { ContentDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: { type: "text", localized: true },
        body: { type: "json", localized: true },
        aside: "json",
        free: "json",
      },
    },
    settings: { kind: "single", fields: { name: "text", footer: "json" } },
  },
};
const BLOCKS = { entries: { kinds: { text: { known: ["type", "text"] } } } };
const COMPLETE = createFakeCompleteness(
  { "pages.body": BLOCKS, "pages.aside": BLOCKS, "settings.footer": BLOCKS },
  { maxNodes: 100 },
);
const text = (value: string, more: Record<string, unknown> = {}) => ({ type: "text", text: value, ...more });
const GONE = { type: "hero", title: "Alt" };
const OLD = [GONE, text("a", { old: 1 }), text("b", { hidden: true })];
const NEW = [text("a"), text("b")];

let content: ContentDefault;
let id: string;

async function boot(withProvider = true): Promise<ContentDefault> {
  const persistence = createFakePersistence();
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(persistence, "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      contract.name === COMPLETENESS.name && withProvider ? boundaryCast<T>(COMPLETE, "host") : undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  return boundaryCast<ContentDefault>(await module.setup(configSchema.parse(MODEL), deps), "host");
}

interface Sent {
  body: Record<string, unknown>;
  query?: Record<string, unknown>;
  context?: Partial<Context>;
}

function run(step: string, { body, query = {}, context = {} }: Sent, instance = content): Promise<RunResult> {
  return runPipeline(
    definePipeline({ name: "save", steps: ["test.context", step] }),
    { params: { id }, body, query, payload: { ...query, ...body } },
    {
      modules: [{ module, instance }],
      steps: { "test.context": async (ctx: Context) => ok({ ...ctx, ...context }) },
      writes: { "test.context": ["keptFields?", "removeUndeclared?"] },
    },
  );
}
const save = (sent: Sent, instance?: ContentDefault) => run("content.update:pages", sent, instance);
const stored = async (locale = "de") => expectOk(await content.get("pages", id, { locale }));

beforeEach(async () => {
  content = await boot();
  id = expectOk(await content.create("pages", { title: "T", body: OLD, aside: [GONE], free: [GONE] })).id;
});

describe("content.update and content.set over parts the site no longer declares", () => {
  it("refuses with the places, their number, the cause and both ways out, and writes nothing", async () => {
    const refused = await save({ body: { body: NEW } });
    expect(refused).toMatchObject({
      status: 409,
      code: "CONFLICT",
      details: {
        reason: "undeclared",
        places: [
          { path: "/body/0", kind: "type", name: "hero" },
          { path: "/body/1/old", kind: "member", name: "old" },
          { path: "/body/2/hidden", kind: "member", name: "hidden" },
        ],
        total: 3,
        unhidden: 1,
      },
    });
    expect(refused.error).toBe(
      `content/default: pages/${id} was not written, because that deletes 3 stored parts the site no longer declares: the block "hero" at /body/0, "old" at /body/1/old, "hidden" at /body/2/hidden; a hidden block becomes visible to visitors; declare them again to keep them, or send dropUndeclared=3 to delete them`,
    );
    expect(JSON.stringify(refused)).not.toContain("Alt");
    expect((await stored())?.body).toEqual(OLD);
  });

  it("writes with the number it named, and says how many parts it deleted", async () => {
    for (const dropUndeclared of ["3", 3]) {
      expect(await save({ body: { body: NEW }, query: { dropUndeclared } })).toMatchObject({
        status: 200,
        result: { body: NEW, _droppedUndeclared: 3 },
      });
      expect((await stored())?.body).toEqual(NEW);
      await content.update("pages", id, { body: OLD });
    }
  });

  it("refuses another number with the one that is right now", async () => {
    const refused = await save({ body: { body: NEW }, query: { dropUndeclared: "2" } });
    expect(refused).toMatchObject({
      status: 409,
      details: { reason: "undeclared", total: 3 },
      error: expect.stringMatching(
        /, and dropUndeclared=2 was sent for another number; .* send dropUndeclared=3 to delete them$/,
      ) as unknown,
    });
    expect(await save({ body: { title: "Neu" }, query: { dropUndeclared: "2" } })).toMatchObject({ status: 200 });
  });

  it("refuses a value of the parameter that is no number", async () => {
    for (const dropUndeclared of ["all", "", "-1", "1.5", true])
      expect(await save({ body: { body: NEW }, query: { dropUndeclared } })).toMatchObject({
        status: 400,
        error: expect.stringMatching(/dropUndeclared (expected|below|must be)/) as unknown,
      });
  });

  it("asks only where the write deletes something: not for another field, the same value or a value that keeps the parts", async () => {
    for (const body of [
      { title: "Neu" },
      { body: OLD },
      { body: [...OLD, text("c")] },
      { body: [text("neu"), ...OLD] },
      { free: [] },
    ]) {
      const saved = await save({ body });
      expect(saved).toMatchObject({ status: 200 });
      expect(saved.result).not.toHaveProperty("_droppedUndeclared");
    }
    expect(await save({ body: { body: [GONE, text("a")] } })).toMatchObject({
      status: 409,
      details: { places: [{ path: "/body/2/old" }, { path: "/body/3/hidden" }], total: 2 },
    });
  });

  it("counts a field that is emptied, and every field of the write together", async () => {
    expect(await save({ body: { body: null, aside: [] } })).toMatchObject({
      status: 409,
      details: { total: 4, places: [{}, {}, {}, { path: "/aside/0" }] },
    });
    expect(await save({ body: { body: null, aside: [] }, query: { dropUndeclared: "4" } })).toMatchObject({
      status: 200,
      result: { body: null, _droppedUndeclared: 4 },
    });
  });

  it("judges the language it writes, and a field without languages in each of them", async () => {
    const translated = { title: "E", body: NEW };
    expect(await save({ body: translated, query: { locale: "en" } })).toMatchObject({ status: 200 });
    expect((await stored("en"))?.body).toEqual(NEW);
    expect(await save({ body: { ...translated, aside: [] }, query: { locale: "en" } })).toMatchObject({
      status: 409,
      details: { total: 1, places: [{ path: "/aside/0" }] },
    });
    expect((await stored())?.body).toEqual(OLD);
  });

  it("names twenty places and counts them all", async () => {
    await content.update("pages", id, { body: Array.from({ length: 25 }, () => GONE) });
    const refused = await save({ body: { body: [] } });
    expect(refused).toMatchObject({
      status: 409,
      details: { total: 25, unhidden: 0 },
      error: expect.stringContaining('"hero" at /body/2 and 22 more; declare') as unknown,
    });
    expect(refused.details?.places).toHaveLength(20);
  });

  it("counts a stored value that is too large to be looked into as one part, with the cause", async () => {
    await content.update("pages", id, { body: Array.from({ length: 60 }, () => text("a")) });
    expect(await save({ body: { body: NEW } })).toMatchObject({
      status: 409,
      details: {
        places: [{ path: "/body", kind: "value", name: "body", cause: "holds more than 100 values" }],
        total: 1,
      },
      error: expect.stringContaining(
        "all of /body, too large to tell its parts apart (holds more than 100 values); send dropUndeclared=1 to delete it",
      ) as unknown,
    });
    expect(await save({ body: { body: NEW }, query: { dropUndeclared: "1" } })).toMatchObject({
      status: 200,
      result: { _droppedUndeclared: 1 },
    });
  });

  it("refuses a write that deletes such parts in a field the caller does not see, and tells nothing of them, also when it is sent a number", async () => {
    const context = { keptFields: { except: ["title", "aside"], whole: true as const } };
    for (const query of [{}, { dropUndeclared: "1" }, { dropUndeclared: "3" }, { dropUndeclared: "4" }]) {
      const refused = await save({ body: { body: NEW, aside: [] }, query, context });
      expect(refused).toMatchObject({
        status: 400,
        code: "VALIDATION",
        error: `content/default: pages/${id} was not written, because it would delete content the site no longer declares in a field this account must not change`,
      });
      expect(refused.details).toEqual({ reason: "kept-undeclared" });
    }
    expect(await stored()).toMatchObject({ body: OLD, aside: [GONE] });
  });

  it("counts for such a caller only the parts in the fields it sees", async () => {
    const context = { keptFields: { except: ["title", "aside"], whole: true as const } };
    const body = { body: OLD, aside: [] };
    expect(await save({ body, context })).toMatchObject({
      status: 409,
      details: { reason: "undeclared", places: [{ path: "/aside/0" }], total: 1, unhidden: 0 },
    });
    expect(await save({ body, query: { dropUndeclared: "1" }, context })).toMatchObject({
      status: 200,
      result: { _droppedUndeclared: 1 },
    });
  });

  it("refuses a field the caller must not change before it compares anything, and leaves one alone that is not sent", async () => {
    const context = { keptFields: { except: ["title", "name"] } };
    for (const query of [{}, { dropUndeclared: "3" }])
      expect((await save({ body: { body: NEW }, query, context })).details).toMatchObject({
        reason: "kept-field",
        fields: [{ field: "body" }],
      });
    await content.set("settings", { name: "N", footer: OLD });
    expect(await run("content.set:settings", { body: { name: "Neu" }, context })).toMatchObject({
      status: 200,
      result: { name: "Neu", footer: OLD },
    });
  });

  it("is asked before by a stale version, which the caller has to read first", async () => {
    expect(await save({ body: { body: NEW }, query: { expectedUpdatedAt: "1" } })).toMatchObject({
      status: 409,
      details: { reason: "stale" },
    });
  });

  it("holds for a single, also for a field that is left out and so emptied", async () => {
    await content.set("settings", { name: "N", footer: OLD });
    const set = (body: Record<string, unknown>, query: Record<string, unknown> = {}) =>
      run("content.set:settings", { body, query });
    for (const body of [{ name: "N" }, { name: "N", footer: NEW }])
      expect(await set(body)).toMatchObject({
        status: 409,
        details: { reason: "undeclared", total: 3 },
        error: expect.stringContaining("content/default: settings was not written") as unknown,
      });
    expect(await set({ name: "Neu", footer: OLD })).toMatchObject({ status: 200 });
    expect(await set({ name: "N" }, { dropUndeclared: "3" })).toMatchObject({
      status: 200,
      result: { footer: null, _droppedUndeclared: 3 },
    });
    expect((await set({ name: "N" })).result).not.toHaveProperty("_droppedUndeclared");
  });

  it("deletes nothing on its own in an import, and everything when the creator of the job agreed", async () => {
    const write = (step: string, agreed: boolean) =>
      run(step, { body: { body: NEW }, context: agreed ? { removeUndeclared: true } : {} });
    expect(await write("content.update:pages?origin=import", false)).toMatchObject({ status: 409 });
    expect(await write("content.update:pages", true)).toMatchObject({ status: 409 });
    expect(await write("content.update:pages?origin=import", true)).toMatchObject({
      status: 200,
      result: { _droppedUndeclared: 3 },
    });
  });

  it("asks nothing without a provider that knows the parts, and in a call of the contract", async () => {
    const plain = await boot(false);
    id = expectOk(await plain.create("pages", { title: "T", body: OLD })).id;
    expect(await save({ body: { body: NEW } }, plain)).toMatchObject({ status: 200 });
    id = expectOk(await content.create("pages", { title: "T", body: OLD })).id;
    expect(await content.update("pages", id, { body: NEW })).toMatchObject({ value: { body: NEW } });
  });
});

describe("content.planImport over parts the site no longer declares", () => {
  const plan = async (type: string, data: Record<string, unknown>, locale = "de") =>
    expectOk(await content.imports.planImport(type, type === "settings" ? undefined : id, data, { locale }));

  it("names what the write deletes, and nothing where it deletes nothing", async () => {
    expect(await plan("pages", { body: NEW })).toMatchObject({
      status: "changed",
      undeclared: {
        total: 3,
        unhidden: 1,
        places: [{ path: "/body/0" }, { path: "/body/1/old" }, { path: "/body/2/hidden" }],
      },
    });
    for (const data of [{ title: "Neu" }, { body: OLD }, { free: [] }])
      expect(await plan("pages", data)).not.toHaveProperty("undeclared");
    expect(await plan("pages", { title: "E", body: NEW }, "en")).not.toHaveProperty("undeclared");
  });

  it("counts for a single what the write of an import deletes, which leaves a field alone that the file does not name", async () => {
    await content.set("settings", { name: "N", footer: OLD });
    expect(await plan("settings", { name: "Neu" })).not.toHaveProperty("undeclared");
    expect(await plan("settings", { name: "Neu", footer: NEW })).toMatchObject({
      status: "changed",
      undeclared: { total: 3, unhidden: 1 },
    });
    expect(await run("content.set:settings?origin=import", { body: { name: "Neu", footer: NEW } })).toMatchObject({
      status: 409,
      details: { reason: "undeclared", total: 3 },
    });
    expect(await run("content.set:settings?origin=import", { body: { name: "Neu" } })).toMatchObject({
      status: 200,
      result: { footer: OLD },
    });
  });
});
