import { describe, expect, it } from "vitest";
import type { ModuleManifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { htmlFields, uncleanedWrites, type WritingManifest } from "./writes.ts";

const KESTREL = "@michaelthielemann/kestrel-";
const html = { type: "string", format: "html" };
const fields = htmlFields([["notes.body", { type: "object", properties: { text: html } }]]);

const module = (name: string, use: string, own: Partial<ModuleManifest> = {}): ModuleManifest => ({
  name,
  use,
  version: null,
  provides: [],
  requires: [],
  optional: [],
  config: { schema: {}, variables: [] },
  steps: [],
  eventHook: false,
  atomicScope: false,
  emits: [],
  ...own,
});
const step = (
  spec: string,
  owner: string,
  description: Partial<StepDescription> = {},
  atomic?: number,
): PipelineStepManifest => ({
  spec,
  name: spec.split(":")[0] ?? spec,
  module: owner,
  description: { summary: "", reads: [], writes: [], ...description },
  ...(atomic === undefined ? {} : { atomic }),
});

const takesBody = { type: "object", properties: { title: {}, body: {} }, additionalProperties: false };
const anything = { type: "object", additionalProperties: true };
const store = (input: Record<string, unknown> = takesBody, atomic?: number) =>
  step(
    "content.create:notes",
    "content/default",
    { effect: "write", writes: ["result"], errors: { 409: "taken" }, input },
    atomic,
  );
const load = step("jobs.load:write", "jobs/default", {
  effect: "write",
  writes: ["actor", "params", "payload"],
  input: anything,
});
const clean = step("validate.sanitize:notes.body", "validate/jsonschema", {
  writes: ["payload.body?"],
  input: anything,
});
const check = step("validate.check:notes.body", "validate/jsonschema", { input: anything });
const own = (...writes: string[]) => step("own.change", "own/feed", { writes });
const run = step("workflow.applyScheduled:notes", "workflow/default", {
  effect: "write",
  reads: ["payload"],
  writes: ["result"],
  input: anything,
});

const modules = [
  module("content/default", `${KESTREL}content-default`, { provides: ["content@1"] }),
  module("validate/jsonschema", `${KESTREL}validate-jsonschema`),
  module("workflow/default", `${KESTREL}workflow-default`, { emits: ["workflow.due"] }),
  module("jobs/default", `${KESTREL}jobs-default`, { emits: ["jobs.write.scheduled"] }),
  module("own/feed", "./modules/feed.ts", { emits: ["feed.received"] }),
];

function found(steps: PipelineStepManifest[], triggers: Partial<WritingManifest["triggers"]> = {}) {
  return uncleanedWrites(fields, {
    modules,
    pipelines: [{ name: "write", steps }],
    triggers: { http: [], events: [], crons: [], ...triggers },
  });
}

const on = (event: string) => ({ events: [{ event, pipeline: "write" }] });
const certainty = (list: ReturnType<typeof found>) => list.map(({ step: spec, certain }) => [spec, certain]);

describe("htmlFields", () => {
  it("finds the mark at any depth and tells a text from a value that holds one", () => {
    const schemas: Array<[string, Record<string, unknown>]> = [
      [
        "notes.body",
        {
          allOf: [{ properties: { list: { type: "array", items: { $ref: "#/$defs/rich" } } } }],
          $defs: { rich: html },
        },
      ],
      ["notes.teaser", { type: ["string", "null"], format: "html" }],
      ["notes.either", { type: ["string", "array"], format: "html" }],
      ["notes.nullable", { anyOf: [html, { type: "null" }] }],
      ["notes.union", { anyOf: [html, { type: "array", items: html }] }],
      ["notes.title", { type: "string" }],
    ];
    expect(htmlFields(schemas)).toEqual([
      { target: "notes.body", type: "notes", field: "body", text: false, cleansText: false },
      { target: "notes.teaser", type: "notes", field: "teaser", text: true, cleansText: true },
      { target: "notes.either", type: "notes", field: "either", text: false, cleansText: true },
      { target: "notes.nullable", type: "notes", field: "nullable", text: true, cleansText: true },
      { target: "notes.union", type: "notes", field: "union", text: false, cleansText: true },
    ]);
  });
});

describe("uncleanedWrites", () => {
  it("is certain for a content write that names the field, and finds nothing behind the cleaning", () => {
    expect(certainty(found([store()]))).toEqual([["content.create:notes", true]]);
    expect(found([check, clean, check, store()])).toEqual([]);
    expect(certainty(found([load, store()], on("jobs.write.scheduled")))).toEqual([["content.create:notes", true]]);
  });

  it("asks for a check of what is cleaned, since the cleaning leaves HTML in a value of another shape as it is", () => {
    expect(certainty(found([clean, store()]))).toEqual([["content.create:notes", true]]);
    expect(found([clean, store()])[0]?.message).toBe(
      'pipeline "write" cleans the field "body" of "notes" with validate.sanitize:notes.body but does not run validate.check:notes.body before content.create:notes, so HTML in a value of another shape, such as a list where the schema has a text, would be stored as it was sent',
    );
    expect(found([check, clean, store()])).toEqual([]);
    expect(found([clean, check, store()])).toEqual([]);
    expect(certainty(found([clean, store(anything)]))).toEqual([["content.create:notes", false]]);
    expect(certainty(found([own("payload.body"), clean, store()]))).toEqual([["content.create:notes", false]]);
    expect(certainty(found([check, load, clean, store()]))).toEqual([["content.create:notes", false]]);
    expect(certainty(found([load, clean, store()]))).toEqual([["content.create:notes", true]]);
    expect(
      certainty(
        found([step("validate.check:notes.title", "validate/jsonschema", { input: anything }), clean, store()]),
      ),
    ).toEqual([["content.create:notes", true]]);
  });

  it("asks for no check where the schema takes a text only and the write declares the field as one", () => {
    const texts = htmlFields([["notes.body", { type: ["string", "null"], format: "html" }]]);
    const of = (body: Record<string, unknown>, ...steps: PipelineStepManifest[]) =>
      certainty(
        uncleanedWrites(texts, {
          modules,
          pipelines: [
            {
              name: "write",
              steps: [...steps, store({ type: "object", properties: { body }, additionalProperties: false })],
            },
          ],
          triggers: { http: [], events: [], crons: [] },
        }),
      );
    const whole = step("validate.sanitizeHtml:body", "validate/jsonschema", {
      writes: ["payload.body?"],
      input: anything,
    });
    for (const cleaning of [clean, whole]) {
      expect(of({ type: ["string", "null"] }, cleaning)).toEqual([]);
      expect(of({ anyOf: [{ type: "string" }, { type: "null" }] }, cleaning)).toEqual([]);
      expect(of({}, cleaning)).toEqual([["content.create:notes", true]]);
      expect(of({ type: ["string", "array"] }, cleaning)).toEqual([["content.create:notes", true]]);
      expect(of({}, check, cleaning)).toEqual([]);
    }
    const inside = store({ type: "object", properties: { body: html }, additionalProperties: false });
    expect(certainty(found([clean, inside]))).toEqual([["content.create:notes", true]]);
  });

  it("goes by what the write takes: a text cleaned as a whole is clean whatever else the schema allows, a value stored as it comes is not", () => {
    const block = { type: "object", properties: { text: html } };
    const either = htmlFields([["notes.body", { anyOf: [block, { type: ["string", "null"], format: "html" }] }]]);
    const plain = htmlFields([["notes.body", { anyOf: [block, { type: "string" }] }]]);
    const whole = step("validate.sanitizeHtml:body", "validate/jsonschema", {
      writes: ["payload.body?"],
      input: anything,
    });
    const of = (list: typeof fields, body: Record<string, unknown>, ...steps: PipelineStepManifest[]) =>
      uncleanedWrites(list, {
        modules,
        pipelines: [
          {
            name: "write",
            steps: [...steps, store({ type: "object", properties: { body }, additionalProperties: false })],
          },
        ],
        triggers: { http: [], events: [], crons: [] },
      });
    const text = { type: ["string", "null"], format: "html" };
    for (const list of [either, plain]) {
      expect(of(list, text, whole)).toEqual([]);
      expect(of(list, text, whole, clean)).toEqual([]);
      expect(of(list, text, check, whole)).toEqual([]);
      expect(certainty(of(list, text, check))).toEqual([["content.create:notes", true]]);
      expect(certainty(of(list, text, whole, load))).toEqual([["content.create:notes", false]]);
      for (const steps of [[whole], [check, whole], [check, whole, check]])
        expect(certainty(of(list, {}, ...steps))).toEqual([["content.create:notes", true]]);
      expect(certainty(of(list, { type: ["string", "object"] }, whole))).toEqual([["content.create:notes", true]]);
    }
    expect(of(either, text, clean)).toEqual([]);
    expect(of(either, text, check, clean, check)).toEqual([]);
    for (const steps of [[clean], [check, clean], [clean, check], [check, clean, check]]) {
      expect(certainty(of(plain, text, ...steps))).toEqual([["content.create:notes", true]]);
      expect(of(plain, text, ...steps, whole)).toEqual([]);
      expect(of(plain, text, whole, ...steps)).toEqual([]);
    }
    expect(of(plain, {}, check, clean, check)).toEqual([]);
    const plainText = { anyOf: [{ type: "string", maxLength: 80 }, { type: "null" }] };
    for (const steps of [[], [check], [check, clean, check], [load]])
      expect(of(plain, plainText, ...steps)).toEqual([]);
    expect(certainty(of(either, plainText, check))).toEqual([["content.create:notes", true]]);
    const foreign = {
      ...store({ type: "object", properties: { body: plainText }, additionalProperties: false }),
      module: "own/content",
    };
    const ofForeign = uncleanedWrites(plain, {
      modules: [...modules, module("own/content", "./modules/content.ts", { provides: ["content@1"] })],
      pipelines: [{ name: "write", steps: [check, foreign] }],
      triggers: { http: [], events: [], crons: [] },
    });
    expect(ofForeign.map(({ certain, hint }) => [certain, hint.split(", or, ")[0]])).toEqual([
      [true, "add validate.sanitizeHtml:body and validate.check:notes.body behind validate.check:notes.body"],
    ]);
    expect(of(plain, { anyOf: [text, { type: "null" }] }, check, clean, check)).toHaveLength(1);
    expect(of(plain, text, check, clean, check)).toEqual([
      expect.objectContaining({
        message:
          'pipeline "write" cleans the field "body" of "notes" with validate.sanitize:notes.body, which leaves a text as it was sent, since the schema marks HTML with format: "html" only inside an object or a list, and runs content.create:notes, which takes a text only, without validate.sanitizeHtml:body before it, so a script would be stored as it was sent',
        hint: 'add validate.sanitizeHtml:body and validate.check:notes.body behind validate.check:notes.body, or mark the text in the schema with format: "html" as well, or, when the HTML comes from a system you trust, name the field with the reason in rawHtml of validate-jsonschema',
      }),
    ]);
    const advice = (list: typeof fields, body: Record<string, unknown>) => of(list, body)[0]?.hint.split(", or, ")[0];
    expect(advice(either, text)).toBe("add validate.sanitize:notes.body in front of content.create:notes");
    expect(advice(plain, text)).toBe("add validate.sanitizeHtml:body in front of content.create:notes");
    expect(advice(plain, {})).toBe(
      "add validate.check:notes.body, validate.sanitize:notes.body and validate.check:notes.body in front of content.create:notes",
    );
  });

  it("asks for both cleanings where a step stores a text field as it comes and the schema marks no text", () => {
    const block = { type: "object", properties: { text: html } };
    const either = htmlFields([["notes.body", { anyOf: [block, html] }]]);
    const plain = htmlFields([["notes.body", { anyOf: [block, { type: "string" }] }]]);
    const whole = step("validate.sanitizeHtml:body", "validate/jsonschema", {
      writes: ["payload.body?"],
      input: anything,
    });
    const copy = step("revisions.saveCopy:notes", "revisions/default", {
      writes: ["result"],
      input: anything,
      storesDocument: true,
    });
    const of = (list: typeof fields, body: Record<string, unknown>, ...steps: PipelineStepManifest[]) =>
      uncleanedWrites(list, {
        modules,
        pipelines: [
          { name: "save", steps: [...steps, copy] },
          {
            name: "write",
            steps: [whole, check, clean, store({ type: "object", properties: { body }, additionalProperties: false })],
          },
        ],
        triggers: { http: [], events: [], crons: [] },
      }).filter(({ pipeline }) => pipeline === "save");
    const text = { type: ["string", "null"], format: "html" };
    expect(of(plain, { type: "string" }, check, clean, check)).toEqual([]);
    expect(certainty(of(plain, { type: "string" }, check))).toEqual([["revisions.saveCopy:notes", false]]);
    for (const steps of [
      [check, clean, whole, check],
      [check, whole, clean],
      [clean, whole, check],
    ])
      expect(of(plain, text, ...steps)).toEqual([]);
    expect(of(either, text, check, clean, check)).toEqual([]);
    expect(of(plain, {}, check, clean, check)).toEqual([]);
    const [open] = of(plain, text, check, clean, check);
    expect(open?.certain).toBe(false);
    expect(open?.message).toContain(
      'cleans the field "body" of "notes" with validate.sanitize:notes.body, which leaves a text as it was sent, since the schema marks HTML with format: "html" only inside an object or a list, and runs revisions.saveCopy:notes without validate.sanitizeHtml:body before it; the step does not declare which fields it takes',
    );
    expect(open?.hint).toBe(
      'add validate.sanitizeHtml:body and validate.check:notes.body behind validate.check:notes.body, or mark the text in the schema with format: "html" as well',
    );
    const hints = (...steps: PipelineStepManifest[]) =>
      of(plain, text, ...steps).map(({ certain, hint }) => [certain, hint]);
    expect(hints()).toEqual([
      [
        false,
        "add validate.check:notes.body, validate.sanitize:notes.body, validate.sanitizeHtml:body and validate.check:notes.body in front of revisions.saveCopy:notes",
      ],
    ]);
    expect(hints(check, whole, check)).toEqual([
      [false, "add validate.sanitize:notes.body and validate.check:notes.body behind validate.check:notes.body"],
    ]);
    expect(hints(clean, whole)).toEqual([
      [false, "add validate.check:notes.body in front of validate.sanitizeHtml:body and behind it"],
    ]);
    expect(hints(whole, load, clean, check)).toEqual([
      [false, "add validate.sanitizeHtml:body and validate.check:notes.body behind validate.check:notes.body"],
    ]);
  });

  it("does not take a validate.check that corrects the field for one that cleans it, nor for one that writes HTML behind the cleaning", () => {
    for (const writes of [["payload.body"], ["payload.body?"], ["payload.*"]]) {
      const corrects = step("validate.check:notes.body", "validate/jsonschema", { writes, input: anything });
      expect(certainty(found([corrects, store()]))).toEqual([["content.create:notes", true]]);
      expect(found([corrects, clean, corrects, store()])).toEqual([]);
    }
  });

  it("finds nothing for a write that refuses the field, of another type or that stores no document", () => {
    expect(found([store({ type: "object", properties: { title: {} }, additionalProperties: false })])).toEqual([]);
    expect(
      found([
        step("content.create:pages", "content/default", { effect: "write", writes: ["result"], input: anything }),
      ]),
    ).toEqual([]);
    expect(
      found([
        step("content.remove:notes", "content/default", {
          effect: "write",
          writes: ["result"],
          errors: { 400: "missing id" },
        }),
      ]),
    ).toEqual([]);
    expect(
      found([
        step("content.mark:notes", "content/default", {
          effect: "write",
          writes: ["result"],
          input: anything,
          storesDocument: false,
        }),
      ]),
    ).toEqual([]);
    expect(
      found([step("own.count:notes", "own/feed", { effect: "write", writes: ["result"], errors: { 409: "busy" } })]),
    ).toEqual([]);
  });

  it("leaves open what a write does not declare", () => {
    expect(certainty(found([store(anything)]))).toEqual([["content.create:notes", false]]);
    expect(
      certainty(
        found([
          step("content.create:notes", "content/default", {
            effect: "write",
            writes: ["result"],
            errors: { 409: "taken" },
          }),
        ]),
      ),
    ).toEqual([["content.create:notes", false]]);
    expect(
      certainty(found([step("own.keep:notes", "own/feed", { effect: "write", writes: ["result"], input: takesBody })])),
    ).toEqual([["own.keep:notes", false]]);
  });

  it("goes by what the trigger hands over: a cron nothing, an event of a Kestrel package no entry", () => {
    expect(found([run], on("workflow.due"))).toEqual([]);
    expect(found([store()], { crons: [{ expression: "0 * * * *", pipeline: "write" }] })).toEqual([]);
    expect(
      certainty(found([run], { ...on("workflow.due"), http: [{ method: "POST", path: "/run", pipeline: "write" }] })),
    ).toEqual([["workflow.applyScheduled:notes", false]]);
    expect(certainty(found([store()], on("feed.received")))).toEqual([["content.create:notes", true]]);
    expect(certainty(found([store()], { events: [...on("workflow.due").events, ...on("note.sent").events] }))).toEqual([
      ["content.create:notes", true],
    ]);
    expect(certainty(found([load, run], on("workflow.due")))).toEqual([["workflow.applyScheduled:notes", false]]);
    const cron = { crons: [{ expression: "0 * * * *", pipeline: "write" }] };
    expect(certainty(found([own("payload?"), store()], cron))).toEqual([["content.create:notes", true]]);
    expect(certainty(found([own("payload.body.html"), store()], cron))).toEqual([["content.create:notes", false]]);
  });

  it("says which steps to add and where: behind the check or the step that brings the entry, and into an atomic group only where that step is in it", () => {
    const advice = (steps: PipelineStepManifest[]) =>
      found(steps).map(({ hint, inGroup }) => [hint.split(", or, ")[0], inGroup])[0];
    const both = "validate.check:notes.body, validate.sanitize:notes.body and validate.check:notes.body";
    const inOne = { ...load, atomic: 1 };
    expect(advice([check, store()])).toEqual([
      "add validate.sanitize:notes.body and validate.check:notes.body behind validate.check:notes.body",
      false,
    ]);
    expect(advice([check, load, store()])).toEqual([`add ${both} behind jobs.load:write`, false]);
    expect(advice([store()])).toEqual([`add ${both} in front of content.create:notes`, false]);
    expect(advice([store(takesBody, 1)])).toEqual([
      `add ${both} in front of the atomic group of content.create:notes`,
      false,
    ]);
    expect(advice([load, store(takesBody, 1)])).toEqual([`add ${both} behind jobs.load:write`, false]);
    expect(advice([inOne, store(takesBody, 1)])).toEqual([`add ${both} behind jobs.load:write`, true]);
    expect(advice([inOne, store()])).toEqual([`add ${both} behind the atomic group of jobs.load:write`, false]);
    expect(advice([clean, store()])).toEqual([
      "add validate.check:notes.body in front of validate.sanitize:notes.body and behind it",
      false,
    ]);
    expect(advice([clean, load, store()])).toEqual([`add ${both} behind jobs.load:write`, false]);
  });

  it("names the check of a restore behind the step that loads the entry of the trash", () => {
    const trash = step("content.loadTrash:notes", "content/default", { effect: "read", writes: ["body", "payload"] });
    const stored = "validate.check:notes.body?origin=trash";
    expect(found([trash, store()])[0]?.hint).toContain(
      `add ${stored}, validate.sanitize:notes.body?origin=trash and ${stored} behind content.loadTrash:notes, or, `,
    );
    expect(found([trash, clean, store()])[0]?.hint).toContain(
      `add ${stored} in front of validate.sanitize:notes.body and behind it`,
    );
    expect(found([trash, step(stored, "validate/jsonschema", { input: anything }), clean, store()])).toEqual([]);
  });

  it("is open when the field is written again behind the cleaning, and not for a write of another field or one that may stay out", () => {
    for (const written of [
      "payload",
      "payload?",
      "payload.*",
      "payload.body",
      "payload.body?",
      "payload.body.html",
      "payload.body.html?",
    ]) {
      expect(certainty(found([check, clean, check, own(written), store()])), written).toEqual([
        ["content.create:notes", false],
      ]);
      expect(found([own(written), check, clean, store()]), written).toEqual([]);
    }
    expect(found([check, clean, own("payload.title", "payload.bodyText", "result"), store()])).toEqual([]);
    expect(found([check, clean, own("payload.body.html?"), store()])[0]?.message).toContain(
      "own.change writes payload.body.html again behind it",
    );
    expect(found([check, clean, own("payload?"), store()])[0]?.message).toContain(
      "own.change writes the payload again behind it",
    );
  });

  it("takes a step of a Kestrel package at its word when it may write the payload", () => {
    const guard = step("workflow.guard:notes", "workflow/default", { writes: ["payload?"] });
    expect(found([check, clean, guard, store()])).toEqual([]);
    expect(
      certainty(
        found([check, clean, { ...guard, description: { ...guard.description, writes: ["payload"] } }, store()]),
      ),
    ).toEqual([["content.create:notes", false]]);
  });
});
