import { describe, expect, it } from "vitest";
import "@michaelthielemann/kestrel-contracts/keptFields";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { COMPLETENESS, type Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import { noteCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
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

const text = { type: "text", localized: true };
const required = { ...text, required: true };
const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  trashRetentionDays: 30,
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: required,
        proof: required,
        code: { type: "slug", unique: true },
        status: { type: "enum", options: ["draft", "published"], required: true },
      },
    },
    notes: {
      kind: "multi",
      fields: { title: required, status: { type: "enum", options: ["draft", "published"], localized: true } },
      completeWhen: { field: "status", equals: "published" },
    },
    settings: { kind: "single", fields: { name: text, remark: text, owner: { type: "text", required: true } } },
  },
};
const SHOWN = ["id", "title", "status", "name"];
const COMPLETE = "content.complete:pages?status=published&initial=draft";
const REQUIRED = { reason: "kept-required" };

async function boot(
  persistence = createFakePersistence(),
  statuses: readonly string[] = ["draft", "published"],
  completeness?: Completeness,
): Promise<ContentDefault> {
  const model = {
    ...MODEL,
    types: {
      ...MODEL.types,
      pages: {
        ...MODEL.types.pages,
        fields: { ...MODEL.types.pages.fields, status: { type: "enum", options: statuses, required: true } },
      },
    },
  };
  const deps: Deps = {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== PERSISTENCE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(persistence, "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      contract.name === COMPLETENESS.name && completeness !== undefined
        ? boundaryCast<T>(completeness, "host")
        : undefined,
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  return boundaryCast<ContentDefault>(await module.setup(configSchema.parse(model), deps), "host");
}

function run(
  content: ContentDefault,
  steps: string[],
  input: Record<string, unknown> = {},
  seen: (ctx: Context) => void = () => {},
  shown: readonly string[] = SHOWN,
): Promise<RunResult> {
  return runPipeline(definePipeline({ name: "test", steps: ["test.keep", ...steps, "test.look"] }), input, {
    modules: [{ module, instance: content }],
    steps: {
      "test.keep": async (ctx: Context) => ok({ ...ctx, keptFields: { except: shown } }),
      "test.taken": async (ctx: Context) =>
        ok({
          ...ctx,
          importCheck: {
            status: "conflict" as const,
            reason: "path" as const,
            path: { path: "/secret", conflict: { reason: "taken" as const, id: "other" } },
          },
        }),
      "test.state": async (ctx: Context) => ok({ ...ctx, payload: { ...ctx.payload, proof: "set by a step" } }),
      "test.correct": async (ctx: Context) =>
        ok(
          noteCorrections(ctx, [
            { path: "/title", value: "Neu", changes: ["edge-white-space"] },
            { path: "/proof", value: "Beleg", changes: ["edge-white-space"] },
          ]),
        ),
      "test.look": async (ctx: Context) => {
        seen(ctx);
        return ok(ctx);
      },
    },
    writes: {
      "test.keep": ["keptFields"],
      "test.taken": ["importCheck"],
      "test.state": ["payload"],
      "test.correct": ["corrections"],
    },
  });
}

const page = async (content: ContentDefault, more: Record<string, unknown> = {}) =>
  expectOk(await content.create("pages", { title: "Titel", proof: "Beleg", code: "a", status: "published", ...more }))
    .id;
const read = async (content: ContentDefault, type: string, id?: string) => expectOk(await content.get(type, id));

function silentAbout(answer: RunResult): void {
  expect(`${answer.error ?? ""} ${JSON.stringify(answer.details ?? {})}`).not.toMatch(/proof|code|remark|owner/);
}

describe("content/default: fields a run must leave as they are", () => {
  it("replaces a single without them, judges a required one by what is stored, and refuses a first save that would leave it empty", async () => {
    const content = await boot();
    const first = await run(content, ["content.set:settings"], { body: { name: "Neu" } });
    expect(first).toMatchObject({ status: 400, details: REQUIRED });
    silentAbout(first);
    expect(await read(content, "settings")).toBeNull();
    expectOk(await content.set("settings", { name: "Alt", remark: "bleibt", owner: "wir" }));
    expect(
      (await run(content, ["content.validate:settings", "content.set:settings"], { body: { name: "Neu" } })).status,
    ).toBe(200);
    expect(await read(content, "settings")).toMatchObject({ name: "Neu", remark: "bleibt", owner: "wir" });
    expect((await run(content, ["content.set:settings"], { body: {} })).status).toBe(200);
    expect(await read(content, "settings")).toMatchObject({ name: null, remark: "bleibt", owner: "wir" });
  });

  it.each([
    ["as an empty text of an older release", ""],
    ["as null", null],
  ])("keeps a required text that is stored %s, and saves what is around it", async (_name, owner) => {
    const db = createFakePersistence();
    const content = await boot(db);
    const single = expectOk(await content.set("settings", { name: "Alt", owner: "wir" }));
    expectOk(await db.updateOne("settings", single.id, { owner }));
    expect(
      (await run(content, ["content.validate:settings", "content.set:settings"], { body: { name: "Neu" } })).status,
    ).toBe(200);
    expect(expectOk(await db.findOne("settings", { id: single.id }))).toMatchObject({ name__de: "Neu", owner });
    const id = await page(content, { proof: "", status: "draft" });
    expect(
      (await run(content, [COMPLETE, "content.update:pages"], { params: { id }, body: { title: "Neu" } })).status,
    ).toBe(200);
    expect(await read(content, "pages", id)).toMatchObject({ title: "Neu", proof: "" });
    expectOk(await db.updateOne("pages", id, { status: "published" }));
    const refused = await run(content, [COMPLETE, "content.update:pages"], {
      params: { id },
      body: { title: "Neuer" },
    });
    expect(refused).toMatchObject({ status: 400, details: REQUIRED });
  });

  it("still lets a step in front of the write set one", async () => {
    const content = await boot();
    const id = await page(content);
    expect(
      (await run(content, ["test.state", "content.update:pages"], { params: { id }, body: { title: "Neu" } })).status,
    ).toBe(200);
    expect(await read(content, "pages", id)).toMatchObject({ title: "Neu", proof: "set by a step" });
  });

  it.each(["content.validate:pages", "content.update:pages", COMPLETE])(
    "refuses a request that sends one in %s, whatever else is wrong with it",
    async (step) => {
      const content = await boot();
      const id = await page(content);
      expect((await run(content, [step], { params: { id }, body: { title: "", code: null } })).details).toEqual({
        reason: "kept-field",
        fields: [{ field: "code", message: "must not be changed by this account" }],
      });
    },
  );

  it("refuses to keep an entry live over a gap in one of them, names none, and names the others only where they are the whole gap", async () => {
    const content = await boot();
    const id = await page(content, { proof: "" });
    for (const title of ["Neu", ""]) {
      const refused = await run(content, [COMPLETE, "content.update:pages"], { params: { id }, body: { title } });
      expect(refused).toMatchObject({
        status: 400,
        details: REQUIRED,
        error: `content/default: pages/${id} cannot stand live, because a required field is empty that this account must not change`,
      });
      silentAbout(refused);
    }
    const whole = await page(content, { code: "b" });
    expect(
      (await run(content, [COMPLETE, "content.update:pages"], { params: { id: whole }, body: { title: "" } })).details,
    ).toEqual({ reason: "incomplete", locale: "de", gaps: [{ locale: "de", paths: ["/title"], total: 1 }], total: 1 });
    expect(
      (await run(content, [COMPLETE, "content.update:pages"], { params: { id: whole }, body: { title: "Neu" } }))
        .status,
    ).toBe(200);
  });

  it("names none whose text the rule of its places cannot read", async () => {
    const unreadable: Completeness = {
      targets: () => ["pages.proof"],
      gaps: () => {
        throw new MarkupRefused("markup-too-deep", "/1/text");
      },
      withoutEmptyTexts: (_target, value) => value,
      withoutUndeclared: (_target, value) => ({ value }),
      undeclared: () => ({ places: [], total: 0, unhidden: 0 }),
    };
    const content = await boot(undefined, undefined, unreadable);
    const id = await page(content);
    const save = (shown?: readonly string[]) =>
      run(content, [COMPLETE, "content.update:pages"], { params: { id }, body: { title: "Neu" } }, undefined, shown);
    expect((await save([...SHOWN, "proof"])).details).toMatchObject({
      reason: "markup-too-deep",
      path: "/proof/1/text",
    });
    const refused = await save();
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-invalid" } });
    silentAbout(refused);
  });

  it("does not say in content.complete that an entry is live whose state it does not see", async () => {
    const save = async (content: ContentDefault, id: string, shown: readonly string[], title: string | null = null) => {
      const refused = await run(
        content,
        [COMPLETE, "content.update:pages"],
        { params: { id }, body: { title } },
        undefined,
        shown,
      );
      expect(refused.status).toBe(400);
      return `${refused.error ?? ""} ${JSON.stringify(refused.details)}`;
    };
    const content = await boot();
    const [whole, gap] = [await page(content), await page(content, { proof: "", code: "b" })];
    const unreadable = (field: string): Completeness => ({
      targets: () => [`pages.${field}`],
      gaps: () => {
        throw new MarkupRefused("markup-too-deep", "/1/text");
      },
      withoutEmptyTexts: (_target, value) => value,
      withoutUndeclared: (_target, value) => ({ value }),
      undeclared: () => ({ places: [], total: 0, unhidden: 0 }),
    });
    const texts = [await save(content, whole, ["title"]), await save(content, gap, ["title"], "Neu")];
    for (const field of ["title", "proof"]) {
      const strict = await boot(undefined, undefined, unreadable(field));
      const id = await page(strict);
      expect(await save(strict, id, ["title", "status"], "Neu")).toContain("live");
      texts.push(await save(strict, id, ["title"], "Neu"));
    }
    expect(await save(content, whole, ["title", "status"])).toContain("cannot stand live");
    for (const text of texts) expect(text).not.toMatch(/live|publish|status/);
    expect(texts[0]).toContain('"/title"');
  });

  it("names the empty fields of an entry whose state it does not see, not the state that asks for them", async () => {
    const content = await boot();
    const { id } = expectOk(await content.create("notes", { title: "Titel", status: "published" }));
    const update = (shown: readonly string[]) =>
      run(content, ["content.update:notes"], { params: { id }, body: { title: null } }, undefined, shown);
    expect((await update(["title", "status"])).details).toEqual({
      fields: [{ field: "status", message: 'cannot be "published" for de: title missing' }],
    });
    const refused = await update(["title"]);
    expect(refused.details).toEqual({ fields: [{ field: "title", message: "required" }] });
    expect(refused.error).not.toMatch(/status|published/);
  });

  describe("an entry from the trash", () => {
    const LOAD = "content.loadTrash:pages?kind=document";
    const NOBODY = { id: null, name: null };
    const trashed = async (content: ContentDefault, more: Record<string, unknown>) => {
      const id = await page(content, more);
      if (content.trash === undefined) throw new Error("no trash");
      expectOk(await content.trash.trash("pages", id, NOBODY));
      expectOk(await content.remove("pages", id));
      return { id, params: { entry: expectOk(await content.trash.list("pages")).items[0]?.id ?? "" } };
    };

    it("comes back whole and offline over a gap in one of them, and the answer says that much", async () => {
      const content = await boot();
      const { id, params } = await trashed(content, { proof: "" });
      const question = await run(
        content,
        [LOAD, "content.requireRestorable:pages?liveField=status&live=published&initial=draft"],
        { params },
      );
      expect(question).toMatchObject({ status: 409, details: { written: "draft", gaps: [], total: 0 } });
      silentAbout(question);
      const restored = await run(
        content,
        [LOAD, `${COMPLETE}&origin=trash`, "content.createWithId:pages?origin=trash", "content.dropTrash:pages"],
        { params },
      );
      expect(restored).toMatchObject({ status: 200, result: { _incomplete: { gaps: [], total: 0 } } });
      expect(await read(content, "pages", id)).toMatchObject({ title: "Titel", proof: "", code: "a", status: "draft" });
    });

    it("is asked for without the state and refused without the address the caller does not see", async () => {
      const content = await boot();
      const { params } = await trashed(content, { proof: "" });
      const ASK = "content.requireRestorable:pages?liveField=status&live=published&initial=draft";
      const question = await run(content, [LOAD, ASK], { params }, undefined, ["title"]);
      expect(question.details).toEqual({ reason: "confirm", gaps: [], total: 0 });
      expect(question.error).not.toContain("draft");
      expect(
        (await run(content, [LOAD, "test.taken", `${ASK}&address=code`], { params }, undefined, ["title", "code"]))
          .details,
      ).toMatchObject({ reason: "path", path: "/secret" });
      const taken = await run(content, [LOAD, "test.taken", `${ASK}&address=code`], { params }, undefined, ["title"]);
      expect(taken.details).toEqual({ reason: "path", pathReason: "taken", holderId: "other" });
      expect(taken.error).not.toContain("/secret");
    });

    it("comes back with a choice that is not offered any more, which is named only to a caller that sees the field", async () => {
      for (const [shown, named] of [
        [["title", "status"], { gaps: [{ locale: "de", paths: ["/status"], total: 1 }] }],
        [["title"], undefined],
      ] as const) {
        const db = createFakePersistence();
        const { id, params } = await trashed(await boot(db, ["draft", "published", "old"]), { status: "old" });
        const content = await boot(db);
        const restored = await run(
          content,
          [LOAD, "content.createWithId:pages?origin=trash", "content.dropTrash:pages"],
          { params },
          undefined,
          shown,
        );
        expect(restored.status, restored.error).toBe(200);
        const unoffered = boundaryCast<{ _unoffered?: unknown }>(restored.result, "json")._unoffered;
        if (named === undefined) expect(unoffered).toBeUndefined();
        else expect(unoffered).toMatchObject(named);
        expect(await read(content, "pages", id)).toMatchObject({ status: "old" });
      }
    });

    it("is refused without the value when another entry holds it by now", async () => {
      const content = await boot();
      const { params } = await trashed(content, { code: "eins" });
      await page(content, { code: "eins" });
      const refused = await run(content, [LOAD, "content.createWithId:pages?origin=trash"], { params });
      expect(refused).toMatchObject({ status: 400, details: { reason: "kept-invalid" } });
      expect(JSON.stringify(refused)).not.toContain("eins");
      silentAbout(refused);
    });
  });

  it("answers the corrections of the others alone", async () => {
    const content = await boot();
    const id = await page(content);
    const saved = await run(content, ["test.correct", "content.update:pages"], {
      params: { id },
      body: { title: "Neu" },
    });
    expect(saved.result).toMatchObject({ _corrected: { corrections: [{ path: "/title" }], total: 1 } });
  });

  it("says of an import what the write will say", async () => {
    const content = await boot();
    const id = await page(content, { proof: "" });
    expectOk(await content.set("settings", { name: "Alt", remark: "bleibt", owner: "wir" }));
    let ctx: Context | undefined;
    const look = (seen: Context) => void (ctx = seen);
    expect(
      (await run(content, ["content.planImport:settings?completeWhen=true"], { body: { name: "Alt" } }, look)).status,
    ).toBe(200);
    expect(ctx?.importCheck).toMatchObject({ status: "unchanged" });
    expect(
      (
        await run(content, ["content.planImport:pages?origin=new"], {
          params: { id: "00000000-0000-4000-8000-000000000001" },
          body: { title: "Neu", status: "draft" },
        })
      ).details,
    ).toEqual(REQUIRED);
    expect(
      (
        await run(
          content,
          ["content.planImport:pages", "content.planComplete:pages?status=published&initial=draft"],
          { params: { id }, body: { title: "" } },
          look,
        )
      ).status,
    ).toBe(200);
    expect(ctx?.importGaps).toMatchObject({ gaps: [{ paths: ["/title"] }], total: 1 });
  });
});
