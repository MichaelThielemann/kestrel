import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Manifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import type { RuleContext } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { rawHtmlRule } from "./ruleRawHtml.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const VALIDATE = "@michaelthielemann/kestrel-validate-jsonschema";
const html = { type: "string", format: "html" };

let dir: string;
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-raw-html-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const step = (spec: string, description: Partial<StepDescription> = {}): PipelineStepManifest => ({
  spec,
  name: spec.split(":")[0] ?? spec,
  module: spec.startsWith("content.") ? "content/default" : "validate/jsonschema",
  description: { summary: spec, reads: [], writes: [], ...description },
});
const create = step("content.create:notes", {
  writes: ["result"],
  input: { type: "object", properties: { body: {}, title: {} }, additionalProperties: false },
  errors: { 409: "taken" },
});
const open = step("content.create:notes", { writes: ["result"], input: { type: "object" }, errors: { 409: "taken" } });
const check = step("validate.check:notes.body");
const sanitize = step("validate.sanitize:notes.body", { writes: ["payload.body?"] });

const CONTENT = {
  name: "content/default",
  use: "@michaelthielemann/kestrel-content-default",
  provides: ["content@1"],
  emits: [],
};
const SITE = { name: "site/default", use: "@michaelthielemann/kestrel-site-default", provides: ["site@1"], emits: [] };
const OWN = { name: "own/notes", use: "./modules/own.ts", provides: [], emits: [] };

function context(
  pipelines: Record<string, PipelineStepManifest[]>,
  config: Record<string, unknown>,
  files: Record<string, string> = {},
  version = "6.1.0",
  types: Record<string, unknown> = {},
): RuleContext {
  const names = Object.keys(pipelines);
  const manifest = boundaryCast<Manifest>(
    {
      core: { version },
      modules: [CONTENT, SITE, OWN],
      pipelines: names.map((name) => ({ name, steps: pipelines[name] })),
      triggers: {
        http: names.map((pipeline) => ({ method: "POST", path: `/${pipeline}`, pipeline })),
        events: [],
        crons: [],
      },
    },
    "host",
  );
  const pipelineFiles = Object.entries(files).map(([name, file]) => ({ file, pipelines: [name] }));
  return boundaryCast<RuleContext>(
    {
      root: dir,
      scratch: dir,
      readFile: readFileOrUndefined,
      answers: new Map(),
      bootCheck: { errors: [], warnings: [], notChecked: [], manifest },
      project: {
        input: {
          config: {
            modules: [
              { use: CONTENT.use, config: { types } },
              { use: VALIDATE, config },
            ],
            triggers: [],
          },
          modules: {},
          pipelines: [],
        },
        configFile: join(dir, "kestrel.config.ts"),
        pipelineFiles,
      },
    },
    "host",
  );
}

describe("validate/raw-html", () => {
  it("is a rule of the 7.0 jump and one of the built-in rules", () => {
    expect(rawHtmlRule.since).toBe("7.0.0");
    expect(DEFAULT_RULES.map((rule) => rule.id)).toContain("validate/raw-html");
  });

  it("names each pipeline the start of 7.0 refuses with its file, and warns about one it cannot judge", async () => {
    await writeFile(join(dir, "body.json"), JSON.stringify({ allOf: [html] }));
    const file = join(dir, "pipelines/createNote.ts");
    const findings = await rawHtmlRule.check(
      context(
        { createNote: [check, create], cleanNote: [check, sanitize, check, create], openNote: [open] },
        { schemas: { "notes.body": "./body.json", "notes.title": { type: "string" } } },
        { createNote: file },
      ),
    );
    expect(findings.map(({ id, severity, tier, fix, where }) => [id, severity, tier, fix.kind, where])).toEqual([
      [
        "validate/raw-html:createNote:content.create:notes:notes.body",
        "error",
        "boot",
        "manual",
        { module: "validate/jsonschema", pipeline: "createNote", file },
      ],
      [
        "validate/raw-html:openNote:content.create:notes:notes.body",
        "warning",
        "boot",
        "manual",
        { module: "validate/jsonschema", pipeline: "openNote" },
      ],
    ]);
    expect(findings[0]?.message).toContain(
      'validate/jsonschema: pipeline "createNote" runs content.create:notes, which stores the field "body" of "notes", without validate.sanitize:notes.body before it',
    );
    expect(findings[0]?.message).toContain(
      "add validate.sanitize:notes.body and validate.check:notes.body behind validate.check:notes.body",
    );
    expect(findings[0]?.suggestion).toBe(
      "from 7.0.0 on the start fails with it: add the steps before the update, 6.x runs them as well; rawHtml exists from 7.0 on and goes in with the update",
    );
    expect(findings[1]?.suggestion).toBe(
      "add validate.check:notes.body, validate.sanitize:notes.body and validate.check:notes.body in front of content.create:notes",
    );
    expect(findings[0]?.docs).toBe(upgradingDocs("validate-raw-html"));
  });

  it("names a pipeline that cleans and never checks, since HTML in a value of another shape is stored by it", async () => {
    const [finding] = await rawHtmlRule.check(
      context({ createNote: [sanitize, create] }, { schemas: { "notes.body": html } }),
    );
    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain("does not run validate.check:notes.body before content.create:notes");
  });

  it("says to add the steps with the update where they go into an atomic group, which 6.x does not start with", async () => {
    const restore = {
      ...step("revisions.restore:notes", { writes: ["body", "payload"] }),
      module: "revisions/default",
      atomic: 1,
    };
    const findings = await rawHtmlRule.check(
      context(
        { restoreNote: [restore, { ...create, atomic: 1 }], openNote: [restore, { ...open, atomic: 1 }] },
        { schemas: { "notes.body": html } },
      ),
    );
    const group = "together with the update, since 6.x does not start with these steps in an atomic group";
    expect(findings.map(({ suggestion }) => suggestion)).toEqual([
      `from 7.0.0 on the start fails with it: add the steps, or rawHtml, ${group}`,
      `add validate.check:notes.body?origin=revision, validate.sanitize:notes.body?origin=revision and validate.check:notes.body?origin=revision behind revisions.restore:notes, ${group}`,
    ]);
  });

  it("says to add the steps of a restore with the update, since 6.x does not start with an origin in them", async () => {
    const restore = {
      ...step("revisions.restore:notes", { writes: ["body", "payload"] }),
      module: "revisions/default",
    };
    const load = step("content.loadTrash:notes", { writes: ["body", "payload"] });
    const findings = await rawHtmlRule.check(
      context({ restoreVersion: [restore, create], restoreEntry: [load, create] }, { schemas: { "notes.body": html } }),
    );
    expect(findings.map(({ suggestion }) => suggestion)).toEqual(
      Array.from(
        { length: 2 },
        () =>
          "from 7.0.0 on the start fails with it: add the steps, or rawHtml, together with the update, since 6.x does not start with an origin in these steps",
      ),
    );
  });

  it("does not take a Kestrel step of 6.x for one that stores an entry, since that version does not declare it", async () => {
    const storing: Partial<StepDescription> = {
      writes: ["result"],
      input: { type: "object" },
      errors: { 409: "taken" },
    };
    const pipelines = {
      previewPath: [{ ...step("site.previewPath:notes", storing), module: SITE.name }],
      ownNote: [{ ...step("own.store:notes", storing), module: OWN.name }],
    };
    const found = async (version: string) =>
      (await rawHtmlRule.check(context(pipelines, { schemas: { "notes.body": html } }, {}, version))).map(
        ({ where }) => where.pipeline,
      );
    expect(await found("6.1.0")).toEqual(["ownNote"]);
    expect(await found("7.0.0")).toEqual(["previewPath", "ownNote"]);
  });

  it("reads from the model which text of a 6.x project holds HTML, since that version does not declare it", async () => {
    const takesText = {
      ...create,
      description: {
        ...create.description,
        input: {
          type: "object",
          properties: { body: { anyOf: [{ type: "string" }, { type: "null" }] } },
          additionalProperties: false,
        },
      },
    };
    const schemas = { "notes.body": { anyOf: [{ type: "object", properties: { text: html } }, { type: "string" }] } };
    const found = async (body: unknown, version = "6.1.0") =>
      (
        await rawHtmlRule.check(
          context({ createNote: [check, sanitize, check, takesText] }, { schemas }, {}, version, {
            notes: { kind: "multi", fields: { body } },
          }),
        )
      ).map(({ severity, message }) => [severity, message.includes("add validate.sanitizeHtml:body")]);
    for (const richtext of ["richtext", { type: "richtext", required: true }])
      expect(await found(richtext)).toEqual([["error", true]]);
    expect(await found("text")).toEqual([]);
    expect(await found("richtext", "7.0.0")).toEqual([]);
  });

  it("stays silent for a stated field, a schema without the mark, a file that cannot be read and a project without the module", async () => {
    const pipelines = { createNote: [create] };
    expect(
      await rawHtmlRule.check(
        context(pipelines, { schemas: { "notes.body": html }, rawHtml: { "notes.body": "written by our own import" } }),
      ),
    ).toEqual([]);
    expect(await rawHtmlRule.check(context(pipelines, { schemas: { "notes.body": { type: "string" } } }))).toEqual([]);
    expect(await rawHtmlRule.check(context(pipelines, { schemas: { "notes.body": "./gone.json" } }))).toEqual([]);
    expect(await rawHtmlRule.check(context(pipelines, {}))).toEqual([]);
  });
});
