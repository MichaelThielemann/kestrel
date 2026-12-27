import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkBoot, type BootWarning } from "@michaelthielemann/kestrel";
import { stepFactory, type Context, type Step } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import type { RestoreOmission } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import { createValidator } from "./impl.ts";
import module from "./module.ts";

type Schema = Record<string, unknown>;

const part = (type: string, more: Schema): Schema => ({
  type: "object",
  properties: { type: { const: type }, ...more },
  required: ["type"],
  additionalProperties: false,
});
const HTML = { type: "string", format: "html" };
const LINK = {
  type: ["object", "null"],
  properties: { type: { const: "url" }, url: { type: "string", "x-kestrel-address": "url" } },
};
const PLAIN: Schema = { type: "array", items: { oneOf: [part("text", { html: HTML }), part("box", {})] } };
const BLOCKS: Schema = {
  type: "array",
  items: {
    oneOf: [
      part("text", {
        html: HTML,
        note: { ...HTML, "x-kestrel-rules": ["noEmptyContent"] },
        size: { type: "number" },
        link: LINK,
      }),
      part("box", { children: { $ref: "#" } }),
    ],
  },
};
const GONE = { type: "gone", html: "a <b and c", link: { type: "url", url: " /a " } };

const make = (schema: Schema = BLOCKS, limits: { maxDepth?: number; maxNodes?: number } = {}) =>
  createValidator({ schemas: { "notes.body": schema }, maxDepth: 32, maxNodes: 20_000, ...limits }, "/", silentLogger);

const stored = (name: string, step: string) =>
  defineModule({
    name,
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => ({}),
    steps: () => ({ [step]: stepFactory(() => async (ctx: Context) => ok(ctx)) }),
    describe: () => ({
      [step]: () => ({
        summary: "a stored entry",
        reads: [],
        writes: ["payload", "undeclaredRestore?", "unofferedRestore?", "restoreOmissions?"],
      }),
    }),
  });

async function bootWith(...steps: string[]): Promise<{ problems: string; warnings: BootWarning[] }> {
  const { errors, warnings } = await checkBoot(
    {
      config: {
        modules: [
          { use: "./content" },
          { use: "./revisions" },
          { use: "./validate", config: { schemas: { "notes.body": PLAIN } } },
        ],
        triggers: [],
        http: null,
      },
      modules: {
        "./content": stored("content/entries", "loadTrash"),
        "./revisions": stored("revisions/entries", "restore"),
        "./validate": module,
      },
      pipelines: [definePipeline({ name: "restoreNote", steps })],
      logger: silentLogger,
    },
    { setup: "all" },
  );
  return {
    problems: errors.map((error) => error.reason).join("\n"),
    warnings: warnings.filter(
      (warning) => warning.code === "module-warning" && warning.check !== "corrections-not-answered",
    ),
  };
}

describe("validate/jsonschema restoredInspector", () => {
  it.each(["trash", "revision"] as const)(
    "names a problem where it stands in the stored value, behind entries that were left out, with origin=%s",
    async (origin) => {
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
    },
  );

  it("judges what a hidden block holds although its mark is no longer declared", async () => {
    const inspect = (await make()).restoredInspector("notes.body", "trash");
    expect(inspect([{ type: "text", hidden: true, size: "big" }])).toMatchObject({
      ok: false,
      problems: [{ path: "/0/size" }],
      undeclared: [{ path: "/0/hidden" }],
    });
    expect(inspect([{ type: "text", hidden: true, size: 1 }])).toMatchObject({
      ok: true,
      undeclared: [{ path: "/0/hidden" }],
    });
  });

  it("passes a value that is undeclared as a whole", async () => {
    const inspect = (await make({ oneOf: [part("text", {}), part("box", {})] })).restoredInspector(
      "notes.body",
      "revision",
    );
    expect(inspect({ type: "gone", a: 1 })).toEqual({
      ok: true,
      problems: [],
      unknownProperties: [],
      undeclared: [{ path: "", kind: "type", name: "gone" }],
    });
  });

  it("refuses a block of a gone type at a place of prefixItems, since the entries behind it would move to other schemas", async () => {
    const schema = {
      type: "array",
      prefixItems: [{ oneOf: [part("text", {}), part("box", {})] }, { type: "number" }],
      items: false,
    };
    const judged = (await make(schema)).restoredInspector("notes.body", "trash")([{ type: "gone" }, 1]);
    expect(judged).toMatchObject({ ok: false, problems: [{ path: "/0/type" }] });
    expect(judged).not.toHaveProperty("undeclared");
  });

  it("refuses a value over maxDepth or maxNodes as a save does, whatever part of it is too large", async () => {
    const inspect = (await make(BLOCKS, { maxNodes: 4 })).restoredInspector("notes.body", "trash");
    expect(inspect([GONE])).toEqual({
      ok: false,
      problems: [
        { path: "/", message: "more than 4 nodes; spread the content over several entries, or raise maxNodes" },
      ],
      unknownProperties: [],
    });
  });

  it("names a text whose HTML a rule cannot read where it stands in the stored value", async () => {
    const deep = `<x>${"<b>".repeat(600)}a</x>`;
    const { refused } = (await make()).restoredInspector(
      "notes.body",
      "revision",
    )([GONE, { type: "text", note: deep }]);
    expect(refused).toMatchObject({ reason: "markup-too-deep", path: "/1/note" });
  });
});

describe("what an entry of the trash cannot come back with", () => {
  const DEEP = "<b>".repeat(600);
  const run = async (payload: Record<string, unknown>, arg: string, before: readonly RestoreOmission[] = []) => {
    const steps: Record<string, Step> = {
      "content.loadTrash": (ctx) => Promise.resolve(ok({ ...ctx, payload, restoreOmissions: before })),
      "test.answer": (ctx) => Promise.resolve(ok({ ...ctx, result: { found: ctx.restoreOmissions } })),
    };
    const validator = await createValidator(
      {
        schemas: {
          "notes.body": BLOCKS,
          "notes.tags": { type: "array", items: { enum: ["a"], "x-kestrel-choice": true } },
          "pages.body": BLOCKS,
        },
        maxDepth: 32,
        maxNodes: 60,
      },
      "/",
      silentLogger,
    );
    const pipeline = definePipeline({
      name: "restoreNote",
      steps: ["content.loadTrash", `validate.findUnrestorable:${arg}`, "test.answer"],
    });
    return (
      await runPipeline(
        pipeline,
        {},
        {
          modules: [{ module, instance: validator }],
          steps,
          writes: { "content.loadTrash": ["payload", "restoreOmissions?"] },
        },
      )
    ).result;
  };

  it("are the texts over the limits, wherever they stand, and a field whose schema refuses the whole value", async () => {
    const body = [
      GONE,
      { type: "text", html: DEEP, note: "<b>x</b>" },
      { type: "gone", html: DEEP },
      { type: "box", children: [{ type: "text", note: DEEP }] },
    ];
    const before: RestoreOmission[] = [{ field: "teaser", reason: "no-field" }];
    expect(await run({ body, tags: "a", bio: DEEP, intro: "<p>x</p>" }, "notes?html=bio,intro", before)).toEqual({
      found: [
        ...before,
        { field: "body", path: "/body/1/html", reason: "markup-too-deep" },
        { field: "body", path: "/body/3/children/0/note", reason: "markup-too-deep" },
        { field: "tags", reason: "value-mismatch" },
        { field: "bio", reason: "markup-too-deep" },
      ],
    });
  });

  it("are the texts over a limit of the whole field alone, so that the ones behind them stay", async () => {
    const framed = (count: number) => ({ type: "text", html: `<p>x</p>${"<iframe></iframe>".repeat(count)}` });
    expect(await run({ body: [framed(900), framed(200), framed(50), framed(100)] }, "notes")).toEqual({
      found: [1, 3].map((n) => ({ field: "body", path: `/body/${n}/html`, reason: "frames-too-complex" })),
    });
  });

  it("are nothing for an entry a restore writes, and for a value too large to be looked into", async () => {
    for (const body of [null, [], Array.from({ length: 100 }, () => ({ type: "text", html: DEEP }))])
      expect(await run({ body, tags: ["b"] }, "notes")).toEqual({ found: [] });
  });

  it("are the parts inside a field that its schema refuses, with what stands in them, or the field when it does not fit without them", async () => {
    const body = [
      { type: "text", html: DEEP, size: "big" },
      { type: "box", children: { 0: { type: "text", html: DEEP } } },
      5,
      GONE,
      { type: "text", html: "<i>x</i>", size: 1 },
    ];
    expect(await run({ body }, "notes")).toEqual({
      found: [
        { field: "body", path: "/body/0/html", reason: "markup-too-deep" },
        ...["/body/0/size", "/body/1/children", "/body/2"].map((path) => ({
          field: "body",
          path,
          reason: "value-mismatch",
        })),
      ],
    });
  });

  it("are what stands around a refused part that it cannot do without, no more than that", async () => {
    const card = {
      type: "object",
      properties: {
        type: { const: "card" },
        text: { type: "string" },
        size: { type: "number" },
        link: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      },
      required: ["type", "text"],
      additionalProperties: false,
    };
    const validator = await createValidator(
      {
        schemas: {
          "notes.body": {
            type: "array",
            items: { oneOf: [card, part("box", { cards: { type: "array", items: card } })] },
          },
          "notes.card": card,
        },
        maxDepth: 32,
        maxNodes: 200,
      },
      "/",
      silentLogger,
    );
    const body = [
      { type: "card", text: 1 },
      { type: "card", text: "x", size: "big" },
      {
        type: "box",
        cards: [
          { type: "card", text: "y" },
          { type: "card", text: [], size: "big" },
        ],
      },
      { type: "card", text: "z", link: { url: 5 } },
    ];
    expect(validator.omissions("notes.body", body)).toEqual(
      ["/body/0", "/body/1/size", "/body/2/cards/1", "/body/3/link"].map((path) => ({
        field: "body",
        path,
        reason: "value-mismatch",
      })),
    );
    expect(validator.omissions("notes.card", { type: "card", text: "x", size: "big" })).toEqual([
      { field: "card", path: "/card/size", reason: "value-mismatch" },
    ]);
    expect(validator.omissions("notes.card", { type: "card", text: 1 })).toEqual([
      { field: "card", reason: "value-mismatch" },
    ]);
  });

  it("are the block around a member that is refused with a value and without one, and the list around an item it cannot do without or whose place has a meaning, whatever is left out beside it", async () => {
    const text = part("text", { text: { type: "string" } });
    const pair = { type: "array", prefixItems: [{ type: "string" }, { type: "number" }], minItems: 2 };
    const marked = {
      type: "array",
      items: { type: "object", properties: { size: { type: "number" } }, required: ["size"] },
      contains: { type: "object", required: ["main"] },
    };
    const box = part("box", {
      kids: { type: "array", items: { oneOf: [text] } },
      pair,
      pairs: { type: "array", items: { anyOf: [pair, { type: "null" }] } },
      marked,
    });
    const validator = await createValidator(
      { schemas: { "notes.body": { type: "array", items: { oneOf: [text, box] } } }, maxDepth: 32, maxNodes: 500 },
      "/",
      silentLogger,
    );
    const good = { type: "text", text: "x" };
    const named = (...body: unknown[]) => validator.omissions("notes.body", body).map(({ path }) => path);
    expect(named(good, { text: "x" }, { type: null, text: "x" }, good)).toEqual(["/body/1", "/body/2"]);
    expect(named(good, { type: "box", kids: [good, { text: "x" }] })).toEqual(["/body/1/kids/1"]);
    expect(named({ text: "x" }, good, { type: "box", pair: [5, 5] }, good)).toEqual(["/body/0", "/body/2/pair"]);
    expect(
      named(good, {
        type: "box",
        pair: [7, 13.4],
        pairs: [
          ["x", 1],
          ["y", {}],
        ],
      }),
    ).toEqual(["/body/1/pair", "/body/1/pairs/1"]);
    expect(
      named(
        5,
        good,
        { type: "box", marked: [{ size: "big", main: true }, { size: 1 }] },
        { type: "box", kids: [{ text: "x" }, good], marked: [7, { size: 2, main: true }] },
      ),
    ).toEqual(["/body/0", "/body/2/marked", "/body/3/kids/0", "/body/3/marked/0"]);
    expect(named(good, { type: "box", marked: [{ size: 1 }, { main: true, size: 2 }, 7] }, { text: "x" })).toEqual([
      "/body/1/marked/2",
      "/body/2",
    ]);
    expect(named({ type: "box", marked: [{ main: true }] }, { type: "box", marked: [] }, 5)).toEqual([
      "/body/0/marked",
      "/body/2",
      "/body/1/marked",
    ]);
  });

  it("are the whole field when a request cannot name as many parts", async () => {
    const validator = await make();
    const items = (count: number) => Array.from({ length: count }, () => ({ type: "text", size: "big" }));
    expect(validator.omissions("notes.body", items(100))).toHaveLength(100);
    expect(validator.omissions("notes.body", items(101))).toEqual([{ field: "body", reason: "value-mismatch" }]);
  });

  it("are looked for in the texts the steps behind it clean, no more and no fewer", async () => {
    const steps = [
      "content.loadTrash:notes",
      "validate.findUnrestorable:notes?html=bio",
      "validate.sanitizeHtml:intro?origin=trash",
    ];
    const { problems } = await bootWith(...steps);
    expect(problems).toContain(
      'runs validate.sanitizeHtml on "intro" behind validate.findUnrestorable:notes?html=bio, which does not look into this field',
    );
    expect(problems).toContain('no validate.sanitizeHtml behind it cleans "bio"');
  });

  it("are looked for behind content.loadTrash of the same type alone, where there is something to look into", async () => {
    expect((await bootWith("validate.findUnrestorable:notes")).problems).toContain(
      'pipeline "restoreNote" runs validate.findUnrestorable:notes without content.loadTrash:notes before it, so there is no entry to look into',
    );
    expect((await bootWith("content.loadTrash:pages", "validate.findUnrestorable:pages")).problems).toContain(
      'validate.findUnrestorable:pages: there is no schema for a field of "pages", and html names no field either; leave the step out',
    );
    expect(
      (await bootWith("content.loadTrash:notes", "validate.findUnrestorable:notes?fields=body")).problems,
    ).toContain('unknown argument "fields"; after the type it takes html');
    expect(await bootWith("content.loadTrash:notes", "validate.findUnrestorable:notes")).toEqual({
      problems: "",
      warnings: [],
    });
    expect(
      await bootWith(
        "content.loadTrash:notes",
        "validate.findUnrestorable:notes?html=bio",
        "validate.sanitizeHtml:bio?origin=trash",
      ),
    ).toEqual({ problems: "", warnings: [] });
  });
});

describe("what a restore of a version corrects", () => {
  const value = [GONE, { type: "text", html: "a <b and c", link: { type: "url", url: " /a " } }];

  it("cleans the texts and corrects the addresses a save does, and none in a part the schema does not declare", async () => {
    const validator = await make();
    expect(validator.sanitize("notes.body", value, undefined, "revision")).toEqual([
      GONE,
      { type: "text", html: "a ", link: { type: "url", url: " /a " } },
    ]);
    const { value: corrected, corrected: changes } = validator.correctAddresses("notes.body", value, true);
    expect(corrected).toEqual([GONE, { type: "text", html: "a <b and c", link: { type: "url", url: "/a" } }]);
    expect(changes.map(({ path }) => path)).toEqual(["/body/1/link/url"]);
  });

  it("empties the texts of declared blocks alone, so that a type declared again takes its blocks as they were stored", async () => {
    const wrap = (...types: Schema[]): Schema => ({ type: "array", items: { oneOf: types } });
    const props = (text: Schema): Schema => ({
      text,
      rows: { type: "array", items: { type: "object", properties: { text } } },
    });
    const intro = part("intro", props({ type: ["string", "null"] }));
    const gone = { type: "gone", text: "", rows: [{ text: "" }] };
    const kept = (await make(wrap(intro, part("box", {})))).withoutEmptyTexts("notes.body", [
      gone,
      { ...gone, type: "intro" },
    ]);
    expect(kept).toEqual([gone, { type: "intro", text: null, rows: [{ text: null }] }]);
    expect(
      (await make(wrap(intro, part("gone", props({ type: "string" }))))).inspect("notes.body", kept),
    ).toMatchObject({ ok: true });
  });
});

describe("a step with an origin", () => {
  it("stands behind revisions.restore of the same type, which no other origin takes the place of", async () => {
    for (const step of ["validate.check:notes.body", "validate.sanitize:notes.body"]) {
      const refusal = `pipeline "restoreNote" runs ${step}?origin=revision without revisions.restore:notes before it, so a sent part the schema does not declare would be saved`;
      for (const ahead of [[], ["revisions.restore:pages"], ["content.loadTrash:notes"]])
        expect((await bootWith(...ahead, `${step}?origin=revision`)).problems).toContain(refusal);
      expect((await bootWith("revisions.restore:notes", `${step}?origin=trash`)).problems).toContain(
        "without content.loadTrash:notes before it",
      );
      expect(await bootWith("revisions.restore:notes", `${step}?origin=revision`)).toEqual({
        problems: "",
        warnings: [],
      });
    }
  });

  it("is refused for validate.sanitizeHtml, whose text holds nothing its schema could miss", async () => {
    expect(
      (await bootWith("revisions.restore:notes", "validate.sanitizeHtml:body?origin=revision")).problems,
    ).toContain(
      "validate.sanitizeHtml:body?origin=revision: after the field it takes origin=trash, for an entry the trash brings back",
    );
  });

  it("is what a warning names for a check behind content.loadTrash that lacks it", async () => {
    const { problems, warnings } = await bootWith(
      "content.loadTrash:notes",
      "validate.check:notes.body",
      "validate.sanitize:notes.body?origin=trash",
    );
    expect(problems).toBe("");
    expect(warnings).toMatchObject([
      {
        check: "trash-entry-refused",
        pipeline: "restoreNote",
        message:
          'pipeline "restoreNote" runs validate.check:notes.body on what the trash holds, which refuses an entry that holds a value over a bound or outside a choice the site has now, or a part it no longer declares',
        hint: "write validate.check:notes.body?origin=trash, which lets such an entry back",
      },
    ]);
    expect(
      (
        await bootWith(
          "content.loadTrash:notes",
          "validate.check:notes.body?origin=trash",
          "validate.sanitize:notes.body?origin=trash",
        )
      ).warnings,
    ).toEqual([]);
    expect((await bootWith("content.loadTrash:pages", "validate.check:notes.body")).warnings).toEqual([]);
  });

  it("is what a warning names for a step behind revisions.restore that lacks it", async () => {
    const { problems, warnings } = await bootWith(
      "revisions.restore:notes",
      "validate.check:notes.body",
      "validate.sanitize:notes.body",
    );
    expect(problems).toBe("");
    expect(warnings).toMatchObject([
      {
        check: "undeclared-in-version",
        pipeline: "restoreNote",
        message:
          'pipeline "restoreNote" runs validate.check:notes.body on an older version, which refuses one that holds a part the site no longer declares',
        hint: "write validate.check:notes.body?origin=revision, which leaves such parts as they are",
      },
      {
        check: "undeclared-in-version",
        message: expect.stringContaining("changes the texts in a part the site no longer declares") as unknown,
      },
    ]);
  });
});
