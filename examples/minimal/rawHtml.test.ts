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
    clean: stepFactory((field: string) => async (ctx: Context) => ok({ ...ctx, payload: { ...ctx.payload, [field]: String(ctx.payload[field]).replace(/<script>.*<\/script>| on\w+="[^"]*"/g, "") } })),
    trim: async (ctx: Context) => ok({ ...ctx, payload: { ...ctx.payload } }),
    receive: async (ctx: Context) => ok({ ...ctx, payload: { body: ctx.payload.body } }),
  }),
  describe: () => ({
    clean: (field: string) => ({ effect: "none" as const, summary: `Clean ${field}`, reads: [], writes: [`payload.${field}?`], input: { type: "object", additionalProperties: true } }),
    trim: { effect: "none" as const, summary: "Trim the texts", reads: [], writes: ["payload?"], input: { type: "object", additionalProperties: true } },
    receive: { effect: "none" as const, summary: "Take the entry out of the message", reads: [], writes: ["payload"], input: { type: "object", additionalProperties: true } },
  }),
});

interface Site {
  steps?: Record<string, string[]>;
  events?: Record<string, string>;
  rawHtml?: Record<string, string>;
  schema?: Record<string, unknown>;
}

const html = { type: ["string", "null"], format: "html" };

async function bootWith({ steps = {}, events = {}, rawHtml, schema = html }: Site): Promise<Kestrel> {
  const used = Object.values(steps).flat();
  const packages: KestrelConfigInput = {
    http: { port: 0, host: "127.0.0.1" },
    modules: [
      { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
      { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
      { use: "@michaelthielemann/kestrel-events-direct", config: {} },
      { use: "@michaelthielemann/kestrel-content-default", config: { types: { notes: { kind: "multi", fields: { title: "text", body: "json" } } } } },
      ...(used.some((step) => step.startsWith("revisions.")) ? [{ use: "@michaelthielemann/kestrel-revisions-default", config: { workingCopies: used.some((step) => step.includes("Copy:")) ? ["notes"] : [] } }] : []),
      { use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas: { "notes.body": schema }, ...(rawHtml === undefined ? {} : { rawHtml }) } },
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
  const pipelines = [definePipeline({ name: "getNote", steps: ["content.get:notes"] }), ...Object.entries(steps).map(([name, list]) => definePipeline({ name, steps: list }))];
  return boot({ config, modules: { ...(await loadModules(root, packages)), "./own.ts": own }, pipelines, root, logger: silentLogger });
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
  return kestrel.warnings.flatMap((warning) => (warning.code === "module-warning" && warning.module === "validate/jsonschema" ? [warning] : []));
}

async function storedBody(kestrel: Kestrel, sent: string): Promise<unknown> {
  const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  const answer = await fetch(`${base}/notes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: sent }) });
  const { id } = boundaryCast<{ id: string }>(await answer.json(), "json");
  return boundaryCast<{ body: unknown }>(await (await fetch(`${base}/notes/${id}`)).json(), "json").body;
}

describe("a pipeline that stores a field marked as HTML without validate.sanitize", () => {
  for (const [name, list] of Object.entries({
    "a create": ["validate.check:notes.body", "content.create:notes"],
    "an update": ["validate.check:notes.body", "content.update:notes"],
    "a write with the cleaning behind it": ["validate.check:notes.body", "content.create:notes", "validate.sanitize:notes.body"],
    "a write behind the cleaning of another field": ["validate.sanitizeHtml:title", "validate.check:notes.body", "content.create:notes"],
    "a restored revision": ["revisions.restore:notes", "validate.check:notes.body", "content.update:notes"],
    "a published working copy": ["revisions.applyCopy:notes", "validate.check:notes.body", "content.update:notes"],
    "an own step that says only that it writes the payload": ["own.trim", "validate.check:notes.body", "content.create:notes"],
  })) {
    it(`stops the start for ${name}`, async () => {
      const outcome = await refusal({ steps: { writeNote: list } });
      expect(outcome).toContain('pipeline "writeNote"');
      expect(outcome).toContain('the field "body" of "notes"');
    });
  }

  it("names collection, field, pipeline, cause and both ways out, for every such pipeline at once", async () => {
    const outcome = await refusal({ steps: { createNote: ["validate.check:notes.body", "content.create:notes"], updateNote: ["content.update:notes"] } });
    expect(outcome.split("\n").map((line) => line.replace(/^.*?validate\/jsonschema: /, ""))).toEqual([
      'pipeline "createNote" runs content.create:notes, which stores the field "body" of "notes", without validate.sanitize:notes.body before it, although the schema of the field marks HTML with format: "html", so a script would be stored as it was sent; add validate.sanitize:notes.body behind validate.check:notes.body, or, when the HTML comes from a system you trust, name the field with the reason in rawHtml of validate-jsonschema',
      'pipeline "updateNote" runs content.update:notes, which stores the field "body" of "notes", without validate.sanitize:notes.body before it, although the schema of the field marks HTML with format: "html", so a script would be stored as it was sent; add validate.sanitize:notes.body in front of content.update:notes, or, when the HTML comes from a system you trust, name the field with the reason in rawHtml of validate-jsonschema',
    ]);
  });

  it("stops the start as well when an event brings the entry", async () => {
    expect(await refusal({ steps: { takeNote: ["own.receive", "content.create:notes"] }, events: { "feed.received": "takeNote" } })).toContain('pipeline "takeNote"');
    expect(await refusal({ steps: { takeNote: ["content.create:notes"] }, events: { "feed.received": "takeNote" } })).toContain('pipeline "takeNote"');
  });

  it("starts with the step, for a field without the mark and for a text cleaned as a whole", async () => {
    expect(await findings({ steps: { createNote: ["validate.check:notes.body", "validate.sanitize:notes.body", "validate.check:notes.body", "content.create:notes"] } })).toEqual([]);
    expect(await findings({ steps: { createNote: ["content.create:notes"] }, schema: { type: "string" } })).toEqual([]);
    expect(await findings({ steps: { createNote: ["validate.sanitizeHtml:body", "content.create:notes"] } })).toEqual([]);
  });

  it("does not count validate.sanitizeHtml for HTML inside a value", async () => {
    expect(await refusal({ steps: { createNote: ["validate.sanitizeHtml:body", "content.create:notes"] }, schema: { type: "object", properties: { text: html } } })).toContain('pipeline "createNote"');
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
    const found = await findings({ steps: { restoreNote: ["validate.sanitize:notes.body", "revisions.restore:notes", "content.update:notes"] } });
    expect(found.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "restoreNote"]]);
    expect(found[0]?.message).toContain("revisions.restore:notes");
    expect(found[0]?.hint).toContain("behind revisions.restore:notes");
  });

  it("starts, and says that a preview shows what a working copy holds", async () => {
    const found = await findings({ steps: { saveNote: ["revisions.saveCopy:notes"], keepNote: ["validate.sanitize:notes.body", "revisions.saveCopy:notes"] } });
    expect(found.map(({ check, pipeline }) => [check, pipeline])).toEqual([["html-not-cleaned", "saveNote"]]);
    expect(found[0]?.message).toContain("revisions.saveCopy:notes");
    expect(found[0]?.message).toContain("preview");
  });
});

describe("a field stated in rawHtml", () => {
  const reason = "comes from the product system, which cleans it";
  const steps = { createNote: ["content.create:notes"], updateNote: ["validate.sanitize:notes.body", "content.update:notes"] };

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
    const kestrel = await bootWith({ steps: { createNote: ["validate.sanitize:notes.body", "content.create:notes"] }, rawHtml: { "notes.body": reason } });
    expect(await storedBody(kestrel, EVIL)).toBe(CLEAN);
    await kestrel.stop();
    expect(kestrel.warnings.flatMap((warning) => (warning.code === "module-warning" ? [warning.check, warning.hint ?? ""] : []))).toEqual(["raw-html", expect.stringContaining('remove "notes.body" from rawHtml')]);
  });

  it("is refused without a reason, for a field without a schema and for one without the mark", async () => {
    expect(await refusal({ steps, rawHtml: { "notes.body": " " } })).toContain("reason");
    expect(await refusal({ steps, rawHtml: { "notes.body": reason, "notes.title": reason } })).toContain('rawHtml names "notes.title", for which schemas has no entry');
    expect(await refusal({ steps, rawHtml: { "notes.body": reason }, schema: { type: "string" } })).toContain('rawHtml names "notes.body", whose schema marks nothing with format: "html"');
  });
});
