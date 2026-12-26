import { describe, expect, it } from "vitest";
import type { ModuleManifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { htmlFields, uncleanedWrites, type WritingManifest } from "./writes.ts";

const KESTREL = "@michaelthielemann/kestrel-";
const html = { type: "string", format: "html" };
const fields = htmlFields([["notes.body", { type: "object", properties: { text: html } }]]);

const module = (name: string, use: string, own: Partial<ModuleManifest> = {}): ModuleManifest => ({ name, use, version: null, provides: [], requires: [], optional: [], config: { schema: {}, variables: [] }, steps: [], eventHook: false, atomicScope: false, emits: [], ...own });
const step = (spec: string, owner: string, description: Partial<StepDescription> = {}, atomic?: number): PipelineStepManifest => ({ spec, name: spec.split(":")[0] ?? spec, module: owner, description: { summary: "", reads: [], writes: [], ...description }, ...(atomic === undefined ? {} : { atomic }) });

const takesBody = { type: "object", properties: { title: {}, body: {} }, additionalProperties: false };
const anything = { type: "object", additionalProperties: true };
const store = (input: Record<string, unknown> = takesBody, atomic?: number) => step("content.create:notes", "content/default", { effect: "write", writes: ["result"], errors: { 409: "taken" }, input }, atomic);
const load = step("jobs.load:write", "jobs/default", { effect: "write", writes: ["actor", "params", "payload"], input: anything });
const clean = step("validate.sanitize:notes.body", "validate/jsonschema", { writes: ["payload.body?"], input: anything });
const check = step("validate.check:notes.body", "validate/jsonschema", { input: anything });
const run = step("workflow.applyScheduled:notes", "workflow/default", { effect: "write", reads: ["payload"], writes: ["result"], input: anything });

const modules = [
  module("content/default", `${KESTREL}content-default`, { provides: ["content@1"] }),
  module("validate/jsonschema", `${KESTREL}validate-jsonschema`),
  module("workflow/default", `${KESTREL}workflow-default`, { emits: ["workflow.due"] }),
  module("jobs/default", `${KESTREL}jobs-default`, { emits: ["jobs.write.scheduled"] }),
  module("own/feed", "./modules/feed.ts", { emits: ["feed.received"] }),
];

function found(steps: PipelineStepManifest[], triggers: Partial<WritingManifest["triggers"]> = {}) {
  return uncleanedWrites(fields, { modules, pipelines: [{ name: "write", steps }], triggers: { http: [], events: [], crons: [], ...triggers } });
}

const on = (event: string) => ({ events: [{ event, pipeline: "write" }] });
const certainty = (list: ReturnType<typeof found>) => list.map(({ step: spec, certain }) => [spec, certain]);

describe("htmlFields", () => {
  it("finds the mark at any depth and tells a text from a value that holds one", () => {
    const schemas: Array<[string, Record<string, unknown>]> = [
      ["notes.body", { allOf: [{ properties: { list: { type: "array", items: { $ref: "#/$defs/rich" } } } }], $defs: { rich: html } }],
      ["notes.teaser", { type: ["string", "null"], format: "html" }],
      ["notes.either", { type: ["string", "array"], format: "html" }],
      ["notes.title", { type: "string" }],
    ];
    expect(htmlFields(schemas)).toEqual([
      { target: "notes.body", type: "notes", field: "body", text: false },
      { target: "notes.teaser", type: "notes", field: "teaser", text: true },
      { target: "notes.either", type: "notes", field: "either", text: false },
    ]);
  });
});

describe("uncleanedWrites", () => {
  it("is certain for a content write that names the field, and finds nothing behind the cleaning", () => {
    expect(certainty(found([store()]))).toEqual([["content.create:notes", true]]);
    expect(found([check, clean, check, store()])).toEqual([]);
    expect(certainty(found([load, store()], on("jobs.write.scheduled")))).toEqual([["content.create:notes", true]]);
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
    expect(found([step("content.create:pages", "content/default", { effect: "write", writes: ["result"], input: anything })])).toEqual([]);
    expect(found([step("content.remove:notes", "content/default", { effect: "write", writes: ["result"], errors: { 400: "missing id" } })])).toEqual([]);
    expect(found([step("content.mark:notes", "content/default", { effect: "write", writes: ["result"], input: anything, storesDocument: false })])).toEqual([]);
    expect(found([step("own.count:notes", "own/feed", { effect: "write", writes: ["result"], errors: { 409: "busy" } })])).toEqual([]);
  });

  it("leaves open what a write does not declare", () => {
    expect(certainty(found([store(anything)]))).toEqual([["content.create:notes", false]]);
    expect(certainty(found([step("content.create:notes", "content/default", { effect: "write", writes: ["result"], errors: { 409: "taken" } })]))).toEqual([["content.create:notes", false]]);
    expect(certainty(found([step("own.keep:notes", "own/feed", { effect: "write", writes: ["result"], input: takesBody })]))).toEqual([["own.keep:notes", false]]);
  });

  it("goes by what the trigger hands over: a cron nothing, an event of a Kestrel package no entry", () => {
    expect(found([run], on("workflow.due"))).toEqual([]);
    expect(found([store()], { crons: [{ expression: "0 * * * *", pipeline: "write" }] })).toEqual([]);
    expect(certainty(found([run], { ...on("workflow.due"), http: [{ method: "POST", path: "/run", pipeline: "write" }] }))).toEqual([["workflow.applyScheduled:notes", false]]);
    expect(certainty(found([store()], on("feed.received")))).toEqual([["content.create:notes", true]]);
    expect(certainty(found([store()], { events: [...on("workflow.due").events, ...on("note.sent").events] }))).toEqual([["content.create:notes", true]]);
    expect(certainty(found([load, run], on("workflow.due")))).toEqual([["workflow.applyScheduled:notes", false]]);
    const fetches = step("own.fetch", "own/feed", { writes: ["payload?"] });
    expect(certainty(found([fetches, store()], { crons: [{ expression: "0 * * * *", pipeline: "write" }] }))).toEqual([["content.create:notes", true]]);
  });

  it("says where the cleaning goes: behind the check or the step that brings the entry, never into an atomic group", () => {
    const hint = (steps: PipelineStepManifest[]) => found(steps)[0]?.hint ?? "";
    expect(hint([check, store()])).toContain("add validate.sanitize:notes.body behind validate.check:notes.body,");
    expect(hint([check, load, store()])).toContain("add validate.sanitize:notes.body behind jobs.load:write,");
    expect(hint([store()])).toContain("add validate.sanitize:notes.body in front of content.create:notes,");
    expect(hint([store(takesBody, 1)])).toContain("add validate.sanitize:notes.body in front of the atomic group of content.create:notes,");
  });

  it("is open when the field is written again behind the cleaning, and not for a write of another field or one that may stay out", () => {
    const writes = (...paths: string[]) => step("own.change", "own/feed", { writes: paths });
    expect(certainty(found([clean, writes("payload"), store()]))).toEqual([["content.create:notes", false]]);
    expect(certainty(found([clean, writes("payload.body?"), store()]))).toEqual([["content.create:notes", false]]);
    expect(found([clean, writes("payload.title", "payload?"), store()])).toEqual([]);
    expect(found([writes("payload"), clean, store()])).toEqual([]);
  });
});
