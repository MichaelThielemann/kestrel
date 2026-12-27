import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  boot,
  defineModule,
  definePipeline,
  ok,
  silentLogger,
  stepFactory,
  type Context,
} from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { generateOpenApi } from "./index.ts";

interface OpenApiResponse {
  description?: string;
  headers?: unknown;
  content: { "application/json": { schema: Record<string, unknown> } };
}

interface OpenApiOperation {
  operationId?: unknown;
  security?: unknown;
  requestBody?: unknown;
  parameters?: Array<{ name: string }>;
  responses: Record<string, OpenApiResponse>;
}

interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: { schemas: { Error: unknown } };
}

const pass = async (ctx: Context) => ok(ctx);
const demo = defineModule({
  name: "demo/x",
  provides: [],
  requires: [],
  configSchema: z.object({}),
  async setup() {
    return {};
  },
  steps: () => ({
    requireUser: pass,
    identifyUser: pass,
    create: stepFactory(() => pass),
    get: stepFactory(() => pass),
    upload: pass,
    download: pass,
    plain: pass,
    publish: pass,
    exportRedirects: pass,
    lonelyExtend: pass,
    replaceAfterExtend: pass,
    list: pass,
    attachToItems: pass,
    redirectish: pass,
    frame: pass,
    render: pass,
  }),
  describe: () => ({
    requireUser: {
      summary: "Require a valid session",
      reads: [],
      writes: [],
      security: "required",
      errors: { 401: "not authenticated" },
    },
    identifyUser: { summary: "Identify the caller if a session exists", reads: [], writes: [], security: "optional" },
    create: (type) => ({
      summary: `Create ${type}`,
      reads: [],
      writes: ["result"],
      input: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
      output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      errors: { 400: "validation failed" },
    }),
    get: (type) => ({
      summary: `Get ${type}`,
      reads: [],
      writes: ["result"],
      query: { locale: { type: "string" } },
      output: { type: "object" },
      errors: { 404: "not found" },
    }),
    upload: {
      summary: "Upload a file",
      reads: ["files"],
      writes: ["result"],
      multipart: true,
      input: { type: "object", properties: { folder: { type: "string" } } },
      output: { type: "object" },
      errors: { 503: "the store is busy" },
    },
    download: {
      summary: "Download a file",
      reads: ["params.id"],
      writes: ["result"],
      binary: true,
      errors: { 404: "not found" },
    },
    plain: { summary: "Plain step", reads: [], writes: [] },
    publish: {
      summary: "Publish",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: { documents: { type: "integer" }, live: { type: "integer" }, errors: { type: "integer" } },
        required: ["documents", "live", "errors"],
      },
    },
    exportRedirects: {
      summary: "Export redirects",
      reads: [],
      writes: ["result.redirects"],
      extendsOutput: {
        type: "object",
        properties: { redirects: { type: "object", properties: { rules: { type: "integer" } }, required: ["rules"] } },
        required: ["redirects"],
      },
    },
    lonelyExtend: {
      summary: "Lonely extend",
      reads: [],
      writes: ["result.extra"],
      extendsOutput: { type: "object", properties: { extra: { type: "string" } }, required: ["extra"] },
    },
    replaceAfterExtend: {
      summary: "Replace after extend",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { onlyThis: { type: "string" } }, required: ["onlyThis"] },
    },
    list: {
      summary: "List",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          items: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
          total: { type: "integer" },
        },
        required: ["items", "total"],
      },
    },
    attachToItems: {
      summary: "Attach to items",
      reads: ["result"],
      writes: ["result.variants"],
      extendsItems: {
        type: "object",
        properties: { variants: { type: "array", items: { type: "string" } } },
        required: ["variants"],
      },
    },
    redirectish: {
      summary: "End with a redirect on a hit, pass through otherwise",
      reads: [],
      writes: ["result?"],
      terminalOutput: {
        type: "object",
        properties: { redirect: { type: "object", properties: { to: { type: "string" } }, required: ["to"] } },
        required: ["redirect"],
      },
    },
    frame: {
      summary: "Frame",
      reads: ["params.id"],
      writes: [],
      input: { type: "object", properties: { focus: { type: "string" } }, additionalProperties: false },
    },
    render: {
      summary: "Render",
      reads: [],
      writes: [],
      input: {
        type: "object",
        properties: { id: { type: "string" }, ids: { type: "array", items: { type: "string" } } },
        required: ["id"],
        additionalProperties: true,
      },
    },
  }),
});
const config = {
  modules: [{ use: "./demo", config: {} }],
  triggers: [
    { http: "POST /pages", pipeline: "createPage" },
    { http: "GET /pages/:id", pipeline: "readPage" },
    { http: "GET /site/*path", pipeline: "readPage" },
    { http: "POST /media", pipeline: "upload" },
    { http: "GET /media/:id/file", pipeline: "download" },
    { http: "GET /plain", pipeline: "plain" },
    { http: "POST /publish-all", pipeline: "publishAll" },
    { http: "POST /lonely-extend", pipeline: "lonelyExtendOnly" },
    { http: "POST /replace-after-extend", pipeline: "replaceAfterExtendOnly" },
    { http: "GET /listed", pipeline: "listed" },
    { http: "GET /single", pipeline: "single" },
    { http: "GET /redirectish/:id", pipeline: "redirectish" },
    { http: "PUT /pictures/:id", pipeline: "frame" },
  ],
  http: null,
};
const pipelines = [
  definePipeline({ name: "createPage", steps: ["demo.requireUser", "demo.create:pages"] }),
  definePipeline({ name: "readPage", steps: ["demo.identifyUser", "demo.get:pages"] }),
  definePipeline({ name: "upload", steps: ["demo.requireUser", "demo.upload"] }),
  definePipeline({ name: "download", steps: ["demo.download"] }),
  definePipeline({ name: "plain", steps: ["demo.plain"] }),
  definePipeline({ name: "publishAll", steps: ["demo.publish", "demo.exportRedirects"] }),
  definePipeline({ name: "lonelyExtendOnly", steps: ["demo.lonelyExtend"] }),
  definePipeline({ name: "replaceAfterExtendOnly", steps: ["demo.exportRedirects", "demo.replaceAfterExtend"] }),
  definePipeline({ name: "listed", steps: ["demo.list", "demo.attachToItems"] }),
  definePipeline({ name: "single", steps: ["demo.replaceAfterExtend", "demo.attachToItems"] }),
  definePipeline({ name: "redirectish", steps: ["demo.redirectish", "demo.get:pages"] }),
  definePipeline({ name: "frame", steps: ["demo.frame", "demo.render"] }),
];

async function generate(mountPath?: string) {
  const kestrel = await boot({ config, modules: { "./demo": demo }, pipelines, logger: silentLogger });
  return boundaryCast<OpenApiDocument>(
    generateOpenApi(kestrel, {
      title: "t",
      version: "1.0.0",
      servers: ["http://localhost:3000"],
      ...(mountPath === undefined ? {} : { mountPath }),
    }),
    "json",
  );
}

describe("kestrel-openapi", () => {
  it("emits one operation per trigger with params, body, responses and security", async () => {
    const doc = await generate();
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths).sort()).toEqual([
      "/listed",
      "/lonely-extend",
      "/media",
      "/media/{id}/file",
      "/pages",
      "/pages/{id}",
      "/pictures/{id}",
      "/plain",
      "/publish-all",
      "/redirectish/{id}",
      "/replace-after-extend",
      "/single",
      "/site/{path}",
    ]);
    const create = doc.paths["/pages"]?.post;
    expect(create?.operationId).toBe("createPage");
    expect(create?.security).toEqual([{ bearerAuth: [] }]);
    expect(create?.requestBody).toMatchObject({ content: { "application/json": { schema: { required: ["title"] } } } });
    expect(Object.keys(create?.responses ?? {}).sort()).toEqual(["200", "400", "401", "500", "503"]);
    const read = doc.paths["/pages/{id}"]?.get;
    expect(read?.security).toEqual([{ bearerAuth: [] }, {}]);
    expect(read?.parameters).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "locale", in: "query", required: false, schema: { type: "string" } },
    ]);
    expect(doc.paths["/site/{path}"]?.get?.parameters?.[0]?.name).toBe("path");
  });

  it("leaves out of the body every property a step with a closed input does not allow, since that step rejects it", async () => {
    const doc = await generate();
    expect(doc.paths["/pictures/{id}"]?.put?.requestBody).toEqual({
      required: true,
      content: {
        "application/json": {
          schema: { type: "object", properties: { focus: { type: "string" } }, additionalProperties: false },
        },
      },
    });
  });

  it("describes the error body with code, retryable and the optional step and details fields", async () => {
    const doc = await generate();
    expect(doc.components.schemas.Error).toEqual({
      type: "object",
      properties: {
        error: { type: "string" },
        code: { type: "string" },
        retryable: { type: "boolean" },
        runId: { type: "string", format: "uuid" },
        step: { type: "string" },
        details: { type: "object", additionalProperties: true },
      },
      required: ["error", "code", "retryable", "runId"],
    });
  });

  it("documents Retry-After on 429 and 503 but not on other error responses", async () => {
    const doc = await generate();
    const create = doc.paths["/pages"]?.post;
    expect(create?.responses["500"]?.headers).toBeUndefined();
    expect(create?.responses["503"]?.headers).toEqual({
      "Retry-After": { description: "seconds until the client may retry", schema: { type: "integer" } },
    });
    expect(doc.paths["/pages/{id}"]?.get?.responses["503"]?.description).toBe(
      "could not be carried out for a reason outside the request; repeat it only when retryable is true, after the Retry-After header",
    );
    const upload = doc.paths["/media"]?.post;
    expect(upload?.responses["401"]?.headers).toBeUndefined();
  });

  it("names the 503 for a body that does not fit on every operation that takes one, beside the text a step declares", async () => {
    const doc = await generate();
    const noRoom =
      'details.reason "body-budget": the bodies of other requests use up the memory set aside for uploads (details.pot "files") or for JSON and form fields ("json"), and nothing has run';
    expect(doc.paths["/pages"]?.post?.responses["503"]?.description).toBe(
      `could not be carried out for a reason outside the request; repeat it only when retryable is true, after the Retry-After header; ${noRoom}`,
    );
    expect(doc.paths["/media"]?.post?.responses["503"]?.description).toBe(`the store is busy; ${noRoom}`);
    expect(doc.paths["/publish-all"]?.post?.requestBody).toBeUndefined();
    expect(doc.paths["/publish-all"]?.post?.responses["503"]?.description).not.toContain("body-budget");
  });

  it("describes multipart uploads and binary downloads", async () => {
    const doc = await generate();
    const upload = doc.paths["/media"]?.post;
    expect(upload?.requestBody).toMatchObject({
      content: {
        "multipart/form-data": {
          schema: { properties: { file: { format: "binary" }, folder: { type: "string" } }, required: ["file"] },
        },
      },
    });
    const download = doc.paths["/media/{id}/file"]?.get;
    expect(download?.responses["200"]).toMatchObject({ content: { "*/*": { schema: { format: "binary" } } } });
  });

  it("steps without an output schema still produce an operation, and output is deterministic", async () => {
    const a = await generate("/api");
    const b = await generate("/api");
    expect(Object.keys(a.paths)[0]).toBe("/api/listed");
    expect(a.paths["/api/plain"]?.get?.responses["200"]).toMatchObject({
      content: { "application/json": { schema: {} } },
    });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("merges extendsOutput into the preceding output's properties and required", async () => {
    const doc = await generate();
    const publishAll = doc.paths["/publish-all"]?.post;
    const schema = publishAll?.responses["200"]?.content["application/json"].schema;
    expect(schema).toEqual({
      type: "object",
      properties: {
        documents: { type: "integer" },
        live: { type: "integer" },
        errors: { type: "integer" },
        redirects: { type: "object", properties: { rules: { type: "integer" } }, required: ["rules"] },
      },
      required: ["documents", "errors", "live", "redirects"],
    });
  });

  it("uses extendsOutput as the output when there was no prior output", async () => {
    const doc = await generate();
    const lonely = doc.paths["/lonely-extend"]?.post;
    expect(lonely?.responses["200"]?.content["application/json"].schema).toEqual({
      type: "object",
      properties: { extra: { type: "string" } },
      required: ["extra"],
    });
  });

  it("lets a later output replace a preceding extendsOutput merge", async () => {
    const doc = await generate();
    const replaced = doc.paths["/replace-after-extend"]?.post;
    expect(replaced?.responses["200"]?.content["application/json"].schema).toEqual({
      type: "object",
      properties: { onlyThis: { type: "string" } },
      required: ["onlyThis"],
    });
  });

  it("merges extendsItems into items[] of a list output", async () => {
    const doc = await generate();
    const listed = doc.paths["/listed"]?.get;
    expect(listed?.responses["200"]?.content["application/json"].schema).toEqual({
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string" }, variants: { type: "array", items: { type: "string" } } },
            required: ["id", "variants"],
          },
        },
        total: { type: "integer" },
      },
      required: ["items", "total"],
    });
  });

  it("merges extendsItems at the root when the output has no items[]", async () => {
    const doc = await generate();
    const single = doc.paths["/single"]?.get;
    expect(single?.responses["200"]?.content["application/json"].schema).toEqual({
      type: "object",
      properties: { onlyThis: { type: "string" }, variants: { type: "array", items: { type: "string" } } },
      required: ["onlyThis", "variants"],
    });
  });

  it("the 200 is anyOf the fold and each distinct terminalOutput", async () => {
    const doc = await generate();
    const redirectish = doc.paths["/redirectish/{id}"]?.get;
    expect(redirectish?.responses["200"]?.content["application/json"].schema).toEqual({
      anyOf: [
        { type: "object" },
        {
          type: "object",
          properties: { redirect: { type: "object", properties: { to: { type: "string" } }, required: ["to"] } },
          required: ["redirect"],
        },
      ],
    });
  });

  it("keeps the plain schema when no step of the pipeline declares a terminalOutput", async () => {
    const doc = await generate();
    const create = doc.paths["/pages"]?.post;
    expect(create?.responses["200"]?.content["application/json"].schema).toEqual({
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    });
  });
});

describe("kestrel-openapi required query parameters", () => {
  it("marks a query parameter required where a step of the pipeline declares it in requiredQuery", async () => {
    const guarded = defineModule({
      name: "guarded/x",
      provides: [],
      requires: [],
      configSchema: z.object({}),
      async setup() {
        return {};
      },
      steps: () => ({ save: pass }),
      describe: () => ({
        save: {
          summary: "Save",
          reads: [],
          writes: [],
          query: { locale: { type: "string" }, expectedUpdatedAt: { type: "integer", minimum: 0 } },
          requiredQuery: ["expectedUpdatedAt"],
        },
      }),
    });
    const kestrel = await boot({
      config: {
        modules: [{ use: "./guarded", config: {} }],
        triggers: [{ http: "PUT /notes/:id", pipeline: "saveNote" }],
        http: null,
      },
      modules: { "./guarded": guarded },
      pipelines: [definePipeline({ name: "saveNote", steps: ["guarded.save"] })],
      logger: silentLogger,
    });
    const doc = boundaryCast<OpenApiDocument>(generateOpenApi(kestrel, { title: "t", version: "1.0.0" }), "json");
    expect(doc.paths["/notes/{id}"]?.put?.parameters).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "locale", in: "query", required: false, schema: { type: "string" } },
      { name: "expectedUpdatedAt", in: "query", required: true, schema: { type: "integer", minimum: 0 } },
    ]);
  });
});

describe("kestrel-openapi error statuses several steps declare", () => {
  const module = defineModule({
    name: "errors/x",
    provides: [],
    requires: [],
    configSchema: z.object({}),
    async setup() {
      return {};
    },
    steps: () => ({ account: pass, again: pass, references: pass, broken: pass }),
    describe: () => ({
      account: { summary: "a", reads: [], writes: [], errors: { 409: "another account", 401: "not authenticated" } },
      again: { summary: "b", reads: [], writes: [], errors: { 401: "not authenticated" } },
      references: { summary: "c", reads: [], writes: [], errors: { 409: "still referenced" } },
      broken: { summary: "d", reads: [], writes: [], errors: { 500: "the stored data is damaged" } },
    }),
  });

  it("names every distinct text of a status in the order of the steps, in place of the default text", async () => {
    const kestrel = await boot({
      config: {
        modules: [{ use: "./errors", config: {} }],
        triggers: [{ http: "DELETE /things", pipeline: "remove" }],
        http: null,
      },
      modules: { "./errors": module },
      pipelines: [
        definePipeline({
          name: "remove",
          steps: ["errors.account", "errors.again", "errors.references", "errors.broken"],
        }),
      ],
      logger: silentLogger,
    });
    const doc = boundaryCast<OpenApiDocument>(generateOpenApi(kestrel, { title: "t", version: "1" }), "json");
    const responses = doc.paths["/things"]?.delete?.responses;
    expect(responses?.["409"]?.description).toBe("another account; still referenced");
    expect(responses?.["401"]?.description).toBe("not authenticated");
    expect(responses?.["500"]?.description).toBe("the stored data is damaged");
    await kestrel.stop();
  });
});
