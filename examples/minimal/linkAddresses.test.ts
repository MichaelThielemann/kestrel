import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { loadModules } from "@michaelthielemann/kestrel/load";
import { silentLogger } from "@michaelthielemann/kestrel/logger";

const root = dirname(fileURLToPath(import.meta.url));
const link = {
  type: ["object", "null"],
  required: ["type"],
  properties: {
    type: { type: "string" },
    url: { type: "string", pattern: "^(?:https:|/)", "x-kestrel-address": "url" },
  },
};
const pipelines = [
  definePipeline({
    name: "createNote",
    steps: [
      "validate.sanitize:notes.blocks",
      "validate.check:notes.blocks",
      "content.validate:notes",
      "content.create:notes",
    ],
  }),
  definePipeline({ name: "updateNote", steps: ["validate.check:notes.blocks", "content.update:notes"] }),
  definePipeline({ name: "checkOnly", steps: ["validate.check:notes.blocks", "content.validate:notes"] }),
  definePipeline({ name: "getNote", steps: ["content.get:notes"] }),
];

describe("a link address sent to a running server", () => {
  let kestrel: Kestrel;
  let base = "";

  beforeAll(async () => {
    const config: KestrelConfigInput = {
      http: { port: 0, host: "127.0.0.1" },
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { types: { notes: { kind: "multi", fields: { blocks: "json" } } } },
        },
        {
          use: "@michaelthielemann/kestrel-validate-jsonschema",
          config: { schemas: { "notes.blocks": { type: "array", items: { type: "object", properties: { link } } } } },
        },
      ],
      triggers: [
        { http: "POST /notes", pipeline: "createNote" },
        { http: "PATCH /notes/:id", pipeline: "updateNote" },
        { http: "POST /checks", pipeline: "checkOnly" },
        { http: "GET /notes/:id", pipeline: "getNote" },
      ],
    };
    kestrel = await boot({
      config,
      modules: await loadModules(root, config),
      pipelines,
      root,
      logger: silentLogger,
      validateOutput: true,
    });
    base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  });

  afterAll(() => kestrel.stop());

  const send = async (method: string, path: string, json?: unknown): Promise<Record<string, unknown>> => {
    const answer = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
    const body = boundaryCast<Record<string, unknown>>(await answer.json(), "json");
    expect(answer.status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const blocks = (url: string) => ({ blocks: [{ link: { type: "external", url } }] });
  const corrected = {
    corrections: [{ path: "/blocks/0/link/url", written: "/a", changes: ["edge-white-space"] }],
    total: 1,
  };

  it("is stored corrected by a create and an update, which say so", async () => {
    const created = await send("POST", "/notes", blocks(" /a "));
    expect(created._corrected).toEqual(corrected);
    expect((await send("GET", `/notes/${String(created.id)}`)).blocks).toEqual(blocks("/a").blocks);
    expect((await send("PATCH", `/notes/${String(created.id)}`, blocks("/a\t ")))._corrected).toMatchObject({
      total: 1,
    });
  });

  it("warns at the start about the pipeline whose answer leaves the correction out, and about no other", () => {
    const warnings = kestrel.warnings.flatMap((warning) =>
      warning.code === "module-warning" && warning.module === "validate/jsonschema"
        ? [`${warning.check} ${warning.pipeline ?? ""}`]
        : [],
    );
    expect(warnings).toEqual(["corrections-not-answered checkOnly"]);
  });
});

describe("a field with HTML and a link address, in a pipeline that only checks it", () => {
  it("still refuses the start: the write of the check counts as no cleaning", async () => {
    const config: KestrelConfigInput = {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { types: { notes: { kind: "multi", fields: { blocks: "json" } } } },
        },
        {
          use: "@michaelthielemann/kestrel-validate-jsonschema",
          config: {
            schemas: {
              "notes.blocks": {
                type: "array",
                items: { type: "object", properties: { text: { type: "string", format: "html" }, link } },
              },
            },
          },
        },
      ],
      triggers: [{ http: "POST /notes", pipeline: "createNote" }],
      http: null,
    };
    const unclean = definePipeline({
      name: "createNote",
      steps: ["validate.check:notes.blocks", "content.create:notes"],
    });
    await expect(
      boot({ config, modules: await loadModules(root, config), pipelines: [unclean], root, logger: silentLogger }),
    ).rejects.toThrow(/validate\.sanitize:notes\.blocks/);
  });
});
