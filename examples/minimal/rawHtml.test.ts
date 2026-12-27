import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boot, type Kestrel, type ModuleWarning } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { loadModules } from "@michaelthielemann/kestrel/load";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { z } from "zod";

const root = dirname(fileURLToPath(import.meta.url));

const EVIL = '<p onclick="alert(1)">ok<script>alert(2)</script></p>';
const CLEAN = "<p>ok</p>";

const own = defineModule({
  name: "own/texts",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async () => ({}),
  steps: () => ({
    clean: stepFactory(
      (field: string) => async (ctx: Context) =>
        ok({
          ...ctx,
          payload: {
            ...ctx.payload,
            [field]: String(ctx.payload[field]).replace(/<script>.*<\/script>| on\w+="[^"]*"/g, ""),
          },
        }),
    ),
    fill: stepFactory(() => async (ctx: Context) => ok(ctx)),
    trim: async (ctx: Context) => ok({ ...ctx, payload: { ...ctx.payload } }),
    receive: async (ctx: Context) => ok({ ...ctx, payload: { body: ctx.payload.body } }),
  }),
  describe: () => ({
    clean: (field: string) => ({
      effect: "none" as const,
      summary: `Clean ${field}`,
      reads: [],
      writes: [`payload.${field}?`],
      input: { type: "object", additionalProperties: true },
    }),
    fill: (path: string) => ({
      effect: "none" as const,
      summary: `Fill ${path}`,
      reads: [],
      writes: [`payload.${path}`],
      input: { type: "object", additionalProperties: true },
    }),
    trim: {
      effect: "none" as const,
      summary: "Trim the texts",
      reads: [],
      writes: ["payload?"],
      input: { type: "object", additionalProperties: true },
    },
    receive: {
      effect: "none" as const,
      summary: "Take the entry out of the message",
      reads: [],
      writes: ["payload"],
      input: { type: "object", additionalProperties: true },
    },
  }),
});

type Entry = string | { atomic: string[] };

interface Site {
  steps?: Record<string, Entry[]>;
  events?: Record<string, string>;
  rawHtml?: Record<string, string>;
  schema?: Record<string, unknown>;
  body?: "json" | "richtext" | "text";
}

const html = { type: ["string", "null"], format: "html" };

async function bootWith({ steps = {}, events = {}, rawHtml, schema = html, body = "json" }: Site): Promise<Kestrel> {
  const used = Object.values(steps).flatMap((list) =>
    list.flatMap((entry) => (typeof entry === "string" ? [entry] : entry.atomic)),
  );
  const packages: KestrelConfigInput = {
    http: { port: 0, host: "127.0.0.1" },
    modules: [
      { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
      { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
      { use: "@michaelthielemann/kestrel-events-direct", config: {} },
      {
        use: "@michaelthielemann/kestrel-content-default",
        config: {
          ...(used.some((step) => step.startsWith("content.loadTrash")) ? { trashRetentionDays: 30 } : {}),
          types: { notes: { kind: "multi", fields: { title: "text", body } } },
        },
      },
      ...(used.some((step) => step.startsWith("revisions."))
        ? [
            {
              use: "@michaelthielemann/kestrel-revisions-default",
              config: { workingCopies: used.some((step) => step.includes("Copy:")) ? ["notes"] : [] },
            },
          ]
        : []),
      {
        use: "@michaelthielemann/kestrel-validate-jsonschema",
        config: { schemas: { "notes.body": schema }, ...(rawHtml === undefined ? {} : { rawHtml }) },
      },
    ],
    triggers: [],
  };
  const config: KestrelConfigInput = {
    ...packages,
    modules: [...packages.modules, { use: "./own.ts", config: {} }],
    triggers: [
      ...(Object.hasOwn(steps, "createNote") ? [{ http: "POST /notes", pipeline: "createNote" }] : []),
      { http: "GET /notes/:id", pipeline: "getNote" },
      ...Object.entries(events).map(([event, pipeline]) => ({ event, pipeline })),
    ],
  };
  const pipelines = [
    definePipeline({ name: "getNote", steps: ["content.get:notes"] }),
    ...Object.entries(steps).map(([name, list]) => definePipeline({ name, steps: list })),
  ];
  return boot({
    config,
    modules: { ...(await loadModules(root, packages)), "./own.ts": own },
    pipelines,
    root,
    logger: silentLogger,
  });
}

async function refusal(site: Site): Promise<string> {
  try {
    await (await bootWith(site)).stop();
    return "it starts";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function findings(site: Site): Promise<ModuleWarning[]> {
  const kestrel = await bootWith(site);
  await kestrel.stop();
  return kestrel.warnings.flatMap((warning) =>
    warning.code === "module-warning" && warning.module === "validate/jsonschema" ? [warning] : [],
  );
}

async function storedBody(kestrel: Kestrel, sent: unknown): Promise<unknown> {
  const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  const answer = await fetch(`${base}/notes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: sent }),
  });
  if (answer.status !== 200) return answer.status;
  const { id } = boundaryCast<{ id: string }>(await answer.json(), "json");
  return boundaryCast<{ body: unknown }>(await (await fetch(`${base}/notes/${id}`)).json(), "json").body;
}

const inserted = <T>(list: readonly T[], at: number, added: readonly T[]): T[] => [
  ...list.slice(0, at),
  ...added,
  ...list.slice(at),
];

function withSteps(list: Entry[], anchor: string, isBehind: boolean, ofGroup: boolean, added: string[]): Entry[] {
  const at = list
    .map((entry) => (typeof entry === "string" ? entry === anchor : entry.atomic.includes(anchor)))
    .lastIndexOf(true);
  const entry = list[at];
  if (entry === undefined) throw new Error(`the advice names ${anchor}, which the pipeline does not run`);
  const behind = isBehind ? 1 : 0;
  if (typeof entry === "string" || ofGroup) return inserted<Entry>(list, at + behind, added);
  return list.map((other) =>
    other === entry ? { atomic: inserted(entry.atomic, entry.atomic.lastIndexOf(anchor) + behind, added) } : other,
  );
}

function advised(list: Entry[], message: string): Entry[] {
  const [, steps = "", side, group, anchor = "", both] =
    /\badd (.+?) (behind|in front of) (the atomic group of )?(\S+?)( and behind it)?(?:, or,? |$)/.exec(message) ?? [];
  const added = steps.split(/, | and /);
  const once = withSteps(list, anchor, side === "behind", group !== undefined, added);
  return both === undefined ? once : withSteps(once, anchor, true, false, added);
}

const REFUSED: Record<string, Entry[]> = {
  "a create alone": ["content.create:notes"],
  "a create": ["validate.check:notes.body", "content.create:notes"],
  "a create that cleans and does not check": ["validate.sanitize:notes.body", "content.create:notes"],
  "a create that cleans the text and does not check": ["validate.sanitizeHtml:body", "content.create:notes"],
  "an update": ["validate.check:notes.body", "content.update:notes"],
  "an update in an atomic group": ["validate.check:notes.body", { atomic: ["content.update:notes"] }],
  "a write with the cleaning behind it": [
    "validate.check:notes.body",
    "content.create:notes",
    "validate.sanitize:notes.body",
  ],
  "a write behind the cleaning of another field": [
    "validate.sanitizeHtml:title",
    "validate.check:notes.body",
    "content.create:notes",
  ],
  "a restored revision": [
    "revisions.restore:notes",
    "validate.check:notes.body?origin=revision",
    "content.update:notes",
  ],
  "a revision restored in an atomic group": [{ atomic: ["revisions.restore:notes", "content.update:notes"] }],
  "a revision read in an atomic group before the write": [
    { atomic: ["revisions.restore:notes"] },
    "content.update:notes",
  ],
  "an entry of the trash": [
    "content.loadTrash:notes",
    { atomic: ["content.createWithId:notes?origin=trash", "content.dropTrash:notes"] },
  ],
  "a published working copy": ["revisions.applyCopy:notes", "validate.check:notes.body", "content.update:notes"],
  "an own step that says only that it writes the payload": [
    "own.trim",
    "validate.check:notes.body",
    "content.create:notes",
  ],
};

describe("a pipeline that stores a field marked as HTML without validate.sanitize", () => {
  for (const [name, list] of Object.entries(REFUSED)) {
    it(`stops the start for ${name}, and starts with either way out the message names`, async () => {
      const outcome = await refusal({ steps: { writeNote: list } });
      expect(outcome).toContain('pipeline "writeNote"');
      expect(outcome).toContain('the field "body" of "notes"');
      const unanswered = list.at(-1) === "validate.sanitize:notes.body" ? ["corrections-not-answered"] : [];
      expect((await findings({ steps: { writeNote: advised(list, outcome) } })).map(({ check }) => check)).toEqual(
        unanswered,
      );
      expect(outcome).toContain("name the field with the reason in rawHtml of validate-jsonschema");
      expect(
        (
          await findings({
            steps: { writeNote: list },
            rawHtml: { "notes.body": "written by our own form builder only" },
          })
        ).map(({ check }) => check),
      ).toEqual([...unanswered, "raw-html"]);
    });
  }

  it("names collection, field, pipeline, cause and both ways out, for every such pipeline at once", async () => {
    const outcome = await refusal({
      steps: {
        createNote: ["validate.check:notes.body", "content.create:notes"],
        updateNote: ["content.update:notes"],
      },
    });
    expect(outcome.split("\n").map((line) => line.replace(/^.*?validate\/jsonschema: /, ""))).toEqual([
      'pipeline "createNote" runs content.create:notes, which stores the field "body" of "notes", without validate.sanitize:notes.body before it, although the schema of the field marks HTML with format: "html", so a script would be stored as it was sent; add validate.sanitize:notes.body and validate.check:notes.body behind validate.check:notes.body, or, when the HTML comes from a system you trust, name the field with the reason in rawHtml of validate-jsonschema',
      'pipeline "updateNote" runs content.update:notes, which stores the field "body" of "notes", without validate.sanitize:notes.body before it, although the schema of the field marks HTML with format: "html", so a script would be stored as it was sent; add validate.check:notes.body, validate.sanitize:notes.body and validate.check:notes.body in front of content.update:notes, or, when the HTML comes from a system you trust, name the field with the reason in rawHtml of validate-jsonschema',
    ]);
  });

  it("stops the start as well when an event brings the entry", async () => {
    expect(
      await refusal({
        steps: { takeNote: ["own.receive", "content.create:notes"] },
        events: { "feed.received": "takeNote" },
      }),
    ).toContain('pipeline "takeNote"');
    expect(
      await refusal({ steps: { takeNote: ["content.create:notes"] }, events: { "feed.received": "takeNote" } }),
    ).toContain('pipeline "takeNote"');
  });

  it("starts with the step, for a field without the mark and for a text cleaned as a whole", async () => {
    expect(
      await findings({
        steps: {
          createNote: [
            "validate.check:notes.body",
            "validate.sanitize:notes.body",
            "validate.check:notes.body",
            "content.create:notes",
          ],
        },
      }),
    ).toEqual([]);
    expect(await findings({ steps: { createNote: ["content.create:notes"] }, schema: { type: "string" } })).toEqual([]);
    for (const cleaning of ["validate.sanitizeHtml:body", "validate.sanitize:notes.body"])
      expect(await findings({ steps: { createNote: [cleaning, "content.create:notes"] }, body: "richtext" })).toEqual(
        [],
      );
  });

  it("refuses the request, with the steps the message names, for HTML in a value of another shape", async () => {
    const list = advised(["content.create:notes"], await refusal({ steps: { createNote: ["content.create:notes"] } }));
    const block = {
      type: "array",
      items: {
        type: "object",
        properties: { kind: { const: "text" }, text: { type: "string", format: "html" } },
        required: ["kind"],
      },
    };
    for (const [schema, sent] of [
      [html, [EVIL]],
      [html, { html: EVIL }],
      [block, [{ kind: "text", text: [EVIL] }]],
      [block, EVIL],
    ] as const) {
      const kestrel = await bootWith({ steps: { createNote: list }, schema });
      expect(await storedBody(kestrel, sent), JSON.stringify(sent)).toBe(400);
      await kestrel.stop();
    }
    const kestrel = await bootWith({
      steps: { createNote: ["validate.sanitizeHtml:body", "content.create:notes"] },
      body: "richtext",
    });
    expect(await storedBody(kestrel, [EVIL])).toBe(400);
    await kestrel.stop();
  });

  it("starts for a rich text cleaned as a whole whose schema allows an object as well, and stores a clean text and no object", async () => {
    const schema = { anyOf: [{ type: "object", properties: { text: html } }, html] };
    for (const cleaning of ["validate.sanitizeHtml:body", "validate.sanitize:notes.body"]) {
      const steps = {
        createNote: [cleaning, "content.create:notes"],
        importNote: [cleaning, "content.createWithId:notes"],
        updateNote: [cleaning, { atomic: ["content.update:notes"] }],
      };
      expect(await findings({ steps, schema, body: "richtext" })).toEqual([]);
      const kestrel = await bootWith({ steps, schema, body: "richtext" });
      const trigger = { kind: "http" as const, name: "test" };
      const id = "0a0a0a0a-0000-4000-8000-00000000000a";
      expect((await kestrel.run("importNote", { trigger, params: { id }, body: { body: EVIL } })).result).toMatchObject(
        { body: CLEAN },
      );
      for (const sent of [{ text: EVIL }, [EVIL]])
        for (const pipeline of ["createNote", "importNote", "updateNote"])
          expect(
            (await kestrel.run(pipeline, { trigger, params: { id }, body: { body: sent } })).status,
            pipeline,
          ).toBe(400);
      expect(await storedBody(kestrel, EVIL)).toBe(CLEAN);
      await kestrel.stop();
      expect(
        await refusal({ steps: { createNote: ["validate.sanitizeHtml:body", "content.create:notes"] }, schema }),
      ).toContain('pipeline "createNote" runs content.create:notes');
    }
  });

  it("is refused for a rich text whose schema marks HTML only inside an object, and cleans the text with either way out the message names", async () => {
    const block = { type: "object", properties: { text: html } };
    const site = { schema: { anyOf: [block, { type: "string" }] }, body: "richtext" as const };
    const checked: Entry[] = [
      "validate.check:notes.body",
      "validate.sanitize:notes.body",
      "validate.check:notes.body",
      "content.create:notes",
    ];
    const outcome = await refusal({ ...site, steps: { createNote: checked } });
    expect(outcome).toContain("validate.sanitize:notes.body, which leaves a text as it was sent");
    for (const way of [
      { ...site, steps: { createNote: advised(checked, outcome) } },
      { ...site, schema: { anyOf: [block, html] }, steps: { createNote: checked } },
    ]) {
      expect(await findings(way)).toEqual([]);
      const kestrel = await bootWith(way);
      expect(await storedBody(kestrel, EVIL)).toBe(CLEAN);
      await kestrel.stop();
    }
  });

  it("starts for a plain text whose schema marks HTML only inside an object, stores the text as it was sent and refuses the object", async () => {
    const schema = { anyOf: [{ type: "object", properties: { text: html } }, { type: "string" }] };
    for (const cleaning of [
      [],
      ["validate.check:notes.body", "validate.sanitize:notes.body", "validate.check:notes.body"],
    ]) {
      const site: Site = { steps: { createNote: [...cleaning, "content.create:notes"] }, schema, body: "text" };
      expect(await findings(site)).toEqual([]);
      const kestrel = await bootWith(site);
      expect(await storedBody(kestrel, "a < b")).toBe("a < b");
      expect(
        (await kestrel.run("createNote", { trigger: { kind: "http", name: "test" }, body: { body: { text: EVIL } } }))
          .status,
      ).toBe(400);
      await kestrel.stop();
    }
  });

  it("does not count validate.sanitizeHtml for HTML inside a value", async () => {
    expect(
      await refusal({
        steps: { createNote: ["validate.check:notes.body", "validate.sanitizeHtml:body", "content.create:notes"] },
        schema: { type: "object", properties: { text: html } },
      }),
    ).toContain('pipeline "createNote" runs content.create:notes');
  });
});

describe("a pipeline whose declarations do not say whether the field is cleaned", () => {
  it("starts, and names the own step that writes the field", async () => {
    const found = await findings({ steps: { createNote: ["own.clean:body", "content.create:notes"] } });
    expect(found.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "createNote"]]);
    expect(found[0]?.message).toContain("own.clean:body");
    expect(found[0]?.hint).toContain("rawHtml");
  });

  it("starts, and names the step that writes the payload again behind the cleaning", async () => {
    const found = await findings({
      steps: { restoreNote: ["validate.sanitize:notes.body", "revisions.restore:notes", "content.update:notes"] },
    });
    expect(found.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "restoreNote"]]);
    expect(found[0]?.message).toContain("revisions.restore:notes");
    expect(found[0]?.hint).toContain("behind revisions.restore:notes");
  });

  it("starts, and names the own step that may write the payload or a part of the field again behind the cleaning", async () => {
    for (const [step, written] of [
      ["own.trim", "the payload"],
      ["own.fill:body.html", "payload.body.html"],
    ] as const) {
      const found = await findings({
        steps: {
          createNote: [
            "validate.check:notes.body",
            "validate.sanitize:notes.body",
            "validate.check:notes.body",
            step,
            "content.create:notes",
          ],
        },
      });
      expect(found.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "createNote"]]);
      expect(found[0]?.message).toContain(`${step} writes ${written} again`);
      expect(advised(["validate.check:notes.body", step, "content.create:notes"], found[0]?.hint ?? "")).toEqual([
        "validate.check:notes.body",
        step,
        "validate.check:notes.body",
        "validate.sanitize:notes.body",
        "validate.check:notes.body",
        "content.create:notes",
      ]);
    }
  });

  it("starts, and says that a preview shows what a working copy holds", async () => {
    const found = await findings({
      steps: {
        saveNote: ["revisions.saveCopy:notes"],
        keepNote: ["validate.check:notes.body", "validate.sanitize:notes.body", "revisions.saveCopy:notes"],
      },
    });
    expect(found.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "saveNote"]]);
    expect(found[0]?.message).toContain("revisions.saveCopy:notes");
    expect(found[0]?.message).toContain("preview");
    const schema = { anyOf: [{ type: "object", properties: { text: html } }, html] };
    const whole = await findings({
      steps: { saveNote: ["validate.sanitizeHtml:body", "revisions.saveCopy:notes"] },
      schema,
      body: "richtext",
    });
    expect(whole.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "saveNote"]]);
  });

  it("starts, says that a working copy keeps a text the schema does not mark, and keeps it clean with the steps it names", async () => {
    const schema = { anyOf: [{ type: "object", properties: { text: html } }, { type: "string" }] };
    const saveNote: Entry[] = [
      "validate.check:notes.body",
      "validate.sanitize:notes.body",
      "validate.check:notes.body",
      "revisions.saveCopy:notes",
    ];
    const site = (list: Entry[]): Site => ({
      steps: { importNote: ["validate.sanitizeHtml:body", "content.createWithId:notes"], saveNote: list },
      schema,
      body: "richtext",
    });
    const found = await findings(site(saveNote));
    expect(found.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "saveNote"]]);
    expect(found[0]?.message).toContain("validate.sanitize:notes.body, which leaves a text as it was sent");
    const way = site(advised(saveNote, found[0]?.hint ?? ""));
    expect(await findings(way)).toEqual([]);
    const kestrel = await bootWith(way);
    const run = {
      trigger: { kind: "http" as const, name: "test" },
      params: { id: "0a0a0a0a-0000-4000-8000-00000000000a" },
      identity: { id: "editor", claims: {} },
    };
    const { result } = await kestrel.run("importNote", { ...run, body: { body: "a" } });
    const expectedUpdatedAt = String(boundaryCast<{ updatedAt: number }>(result, "json").updatedAt);
    const save = async (body: unknown): Promise<unknown> =>
      (await kestrel.run("saveNote", { ...run, query: { expectedUpdatedAt }, body: { body } })).result;
    expect(await save(EVIL)).toMatchObject({ snapshot: { body: CLEAN } });
    await kestrel.stop();
  });
});

describe("a field stated in rawHtml", () => {
  const reason = "comes from the product system, which cleans it";
  const steps = {
    createNote: ["content.create:notes"],
    updateNote: ["validate.check:notes.body", "validate.sanitize:notes.body", "content.update:notes"],
  };

  it("starts, stores what was sent, and stays a finding with its reason and the pipelines that store it", async () => {
    const kestrel = await bootWith({ steps, rawHtml: { "notes.body": reason } });
    expect(await storedBody(kestrel, EVIL)).toBe(EVIL);
    await kestrel.stop();
    const found = await findings({ steps, rawHtml: { "notes.body": reason } });
    expect(found.map(({ check }) => check)).toEqual(["raw-html"]);
    expect(found[0]?.message).toContain('the field "body" of "notes"');
    expect(found[0]?.message).toContain(reason);
    expect(found[0]?.message).toContain("createNote");
    expect(found[0]?.message).not.toContain("updateNote");
  });

  it("does not turn a cleaning step off", async () => {
    const kestrel = await bootWith({
      steps: { createNote: ["validate.check:notes.body", "validate.sanitize:notes.body", "content.create:notes"] },
      rawHtml: { "notes.body": reason },
    });
    expect(await storedBody(kestrel, EVIL)).toBe(CLEAN);
    await kestrel.stop();
    expect(
      kestrel.warnings.flatMap((warning) =>
        warning.code === "module-warning" ? [warning.check, warning.hint ?? ""] : [],
      ),
    ).toEqual(["raw-html", expect.stringContaining('remove "notes.body" from rawHtml')]);
  });

  it("is refused without a reason, for a field without a schema and for one without the mark", async () => {
    expect(await refusal({ steps, rawHtml: { "notes.body": " " } })).toContain("reason");
    expect(await refusal({ steps, rawHtml: { "notes.body": reason, "notes.title": reason } })).toContain(
      'rawHtml names "notes.title", for which schemas has no entry',
    );
    expect(await refusal({ steps, rawHtml: { "notes.body": reason }, schema: { type: "string" } })).toContain(
      'rawHtml names "notes.body", whose schema marks nothing with format: "html"',
    );
  });
});
