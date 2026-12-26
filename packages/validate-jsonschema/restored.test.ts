import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkBoot, type BootWarning } from "@michaelthielemann/kestrel";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { createValidator } from "./impl.ts";
import module from "./module.ts";

type Schema = Record<string, unknown>;

const part = (type: string, more: Schema): Schema => ({ type: "object", properties: { type: { const: type }, ...more }, required: ["type"], additionalProperties: false });
const HTML = { type: "string", format: "html" };
const LINK = { type: ["object", "null"], properties: { type: { const: "url" }, url: { type: "string", "x-kestrel-address": "url" } } };
const PLAIN: Schema = { type: "array", items: { oneOf: [part("text", { html: HTML }), part("box", {})] } };
const BLOCKS: Schema = { type: "array", items: { oneOf: [part("text", { html: HTML, note: { ...HTML, "x-kestrel-rules": ["noEmptyContent"] }, size: { type: "number" }, link: LINK }), part("box", { children: { $ref: "#" } })] } };
const GONE = { type: "gone", html: "a <b and c", link: { type: "url", url: " /a " } };

const make = (schema: Schema = BLOCKS, limits: { maxDepth?: number; maxNodes?: number } = {}) => createValidator({ schemas: { "notes.body": schema }, maxDepth: 32, maxNodes: 20_000, ...limits }, "/", silentLogger);

describe("validate/jsonschema restoredInspector", () => {
  it.each(["trash", "revision"] as const)("names a problem where it stands in the stored value, behind entries that were left out, with origin=%s", async (origin) => {
    const inspect = (await make()).restoredInspector("notes.body", origin);
    const box = { type: "box", children: [GONE, { type: "text", size: "big" }, GONE] };
    expect(inspect([GONE, GONE, { type: "text", old: 1 }, box])).toEqual({
      ok: false,
      problems: [{ path: "/3/children/1/size", message: "must be number" }],
      unknownProperties: [],
      undeclared: [
        { path: "/0", kind: "type", name: "gone" },
        { path: "/1", kind: "type", name: "gone" },
        { path: "/2/old", kind: "member", name: "old" },
        { path: "/3/children/0", kind: "type", name: "gone" },
        { path: "/3/children/2", kind: "type", name: "gone" },
      ],
    });
  });

  it("judges what a hidden block holds although its mark is no longer declared", async () => {
    const inspect = (await make()).restoredInspector("notes.body", "trash");
    expect(inspect([{ type: "text", hidden: true, size: "big" }])).toMatchObject({ ok: false, problems: [{ path: "/0/size" }], undeclared: [{ path: "/0/hidden" }] });
    expect(inspect([{ type: "text", hidden: true, size: 1 }])).toMatchObject({ ok: true, undeclared: [{ path: "/0/hidden" }] });
  });

  it("passes a value that is undeclared as a whole", async () => {
    const inspect = (await make({ oneOf: [part("text", {}), part("box", {})] })).restoredInspector("notes.body", "revision");
    expect(inspect({ type: "gone", a: 1 })).toEqual({ ok: true, problems: [], unknownProperties: [], undeclared: [{ path: "", kind: "type", name: "gone" }] });
  });

  it("refuses a block of a gone type at a place of prefixItems, since the entries behind it would move to other schemas", async () => {
    const schema = { type: "array", prefixItems: [{ oneOf: [part("text", {}), part("box", {})] }, { type: "number" }], items: false };
    const judged = (await make(schema)).restoredInspector("notes.body", "trash")([{ type: "gone" }, 1]);
    expect(judged).toMatchObject({ ok: false, problems: [{ path: "/0/type" }] });
    expect(judged).not.toHaveProperty("undeclared");
  });

  it("refuses a value over maxDepth or maxNodes as a save does, whatever part of it is too large", async () => {
    const inspect = (await make(BLOCKS, { maxNodes: 4 })).restoredInspector("notes.body", "trash");
    expect(inspect([GONE])).toEqual({ ok: false, problems: [{ path: "/", message: "more than 4 nodes" }], unknownProperties: [] });
  });

  it("names a text whose HTML a rule cannot read where it stands in the stored value", async () => {
    const deep = `<x>${"<b>".repeat(600)}a</x>`;
    const { refused } = (await make()).restoredInspector("notes.body", "revision")([GONE, { type: "text", note: deep }]);
    expect(refused).toMatchObject({ reason: "markup-too-deep", path: "/1/note" });
  });
});

describe("what a restore of a version corrects", () => {
  const value = [GONE, { type: "text", html: "a <b and c", link: { type: "url", url: " /a " } }];

  it("cleans the texts and corrects the addresses a save does, and none in a part the schema does not declare", async () => {
    const validator = await make();
    expect(validator.sanitize("notes.body", value, undefined, "revision")).toEqual([GONE, { type: "text", html: "a ", link: { type: "url", url: " /a " } }]);
    const { value: corrected, corrected: changes } = validator.correctAddresses("notes.body", value, true);
    expect(corrected).toEqual([GONE, { type: "text", html: "a <b and c", link: { type: "url", url: "/a" } }]);
    expect(changes.map(({ path }) => path)).toEqual(["/body/1/link/url"]);
  });

  it("empties the texts of declared blocks alone, so that a type declared again takes its blocks as they were stored", async () => {
    const wrap = (...types: Schema[]): Schema => ({ type: "array", items: { oneOf: types } });
    const props = (text: Schema): Schema => ({ text, rows: { type: "array", items: { type: "object", properties: { text } } } });
    const intro = part("intro", props({ type: ["string", "null"] }));
    const gone = { type: "gone", text: "", rows: [{ text: "" }] };
    const kept = (await make(wrap(intro, part("box", {})))).withoutEmptyTexts("notes.body", [gone, { ...gone, type: "intro" }]);
    expect(kept).toEqual([gone, { type: "intro", text: null, rows: [{ text: null }] }]);
    expect((await make(wrap(intro, part("gone", props({ type: "string" }))))).inspect("notes.body", kept)).toMatchObject({ ok: true });
  });
});

describe("a step with an origin", () => {
  const stored = (name: string, step: string) =>
    defineModule({
      name,
      provides: [],
      requires: [],
      configSchema: z.object({}).strict(),
      setup: async () => ({}),
      steps: () => ({ [step]: stepFactory(() => async (ctx: Context) => ok(ctx)) }),
      describe: () => ({ [step]: () => ({ summary: "a stored entry", reads: [], writes: ["payload", "undeclaredRestore?", "unofferedRestore?"] }) }),
    });

  async function bootWith(...steps: string[]): Promise<{ problems: string; warnings: BootWarning[] }> {
    const { errors, warnings } = await checkBoot(
      {
        config: { modules: [{ use: "./content" }, { use: "./revisions" }, { use: "./validate", config: { schemas: { "notes.body": PLAIN } } }], triggers: [], http: null },
        modules: { "./content": stored("content/entries", "loadTrash"), "./revisions": stored("revisions/entries", "restore"), "./validate": module },
        pipelines: [definePipeline({ name: "restoreNote", steps })],
        logger: silentLogger,
      },
      { setup: "all" },
    );
    return { problems: errors.map((error) => error.reason).join("\n"), warnings: warnings.filter((warning) => warning.code === "module-warning" && warning.check !== "corrections-not-answered") };
  }

  it("stands behind revisions.restore of the same type, which no other origin takes the place of", async () => {
    for (const step of ["validate.check:notes.body", "validate.sanitize:notes.body"]) {
      const refusal = `pipeline "restoreNote" runs ${step}?origin=revision without revisions.restore:notes before it, so a sent part the schema does not declare would be saved`;
      for (const ahead of [[], ["revisions.restore:pages"], ["content.loadTrash:notes"]]) expect((await bootWith(...ahead, `${step}?origin=revision`)).problems).toContain(refusal);
      expect((await bootWith("revisions.restore:notes", `${step}?origin=trash`)).problems).toContain("without content.loadTrash:notes before it");
      expect(await bootWith("revisions.restore:notes", `${step}?origin=revision`)).toEqual({ problems: "", warnings: [] });
    }
  });

  it("is refused for validate.sanitizeHtml, whose text holds nothing its schema could miss", async () => {
    expect((await bootWith("revisions.restore:notes", "validate.sanitizeHtml:body?origin=revision")).problems).toContain("validate.sanitizeHtml:body?origin=revision: after the field it takes origin=trash, for an entry the trash brings back");
  });

  it("is what a warning names for a check behind content.loadTrash that lacks it", async () => {
    const { problems, warnings } = await bootWith("content.loadTrash:notes", "validate.check:notes.body", "validate.sanitize:notes.body?origin=trash");
    expect(problems).toBe("");
    expect(warnings).toMatchObject([
      {
        check: "trash-entry-refused",
        pipeline: "restoreNote",
        message: 'pipeline "restoreNote" runs validate.check:notes.body on what the trash holds, which refuses an entry that holds a value over a bound or outside a choice the site has now, or a part it no longer declares',
        hint: "write validate.check:notes.body?origin=trash, which lets such an entry back",
      },
    ]);
    expect((await bootWith("content.loadTrash:notes", "validate.check:notes.body?origin=trash", "validate.sanitize:notes.body?origin=trash")).warnings).toEqual([]);
    expect((await bootWith("content.loadTrash:pages", "validate.check:notes.body")).warnings).toEqual([]);
  });

  it("is what a warning names for a step behind revisions.restore that lacks it", async () => {
    const { problems, warnings } = await bootWith("revisions.restore:notes", "validate.check:notes.body", "validate.sanitize:notes.body");
    expect(problems).toBe("");
    expect(warnings).toMatchObject([
      { check: "undeclared-in-version", pipeline: "restoreNote", message: 'pipeline "restoreNote" runs validate.check:notes.body on an older version, which refuses one that holds a part the site no longer declares', hint: "write validate.check:notes.body?origin=revision, which leaves such parts as they are" },
      { check: "undeclared-in-version", message: expect.stringContaining("changes the texts in a part the site no longer declares") as unknown },
    ]);
  });
});
