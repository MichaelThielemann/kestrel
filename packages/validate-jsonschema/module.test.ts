import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module, { configSchema } from "./module.ts";
import type { Validator } from "./impl.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const dir = tempDir("kestrel-validate-jsonschema-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

writeFileSync(
  join(dir, "blocks.json"),
  JSON.stringify({ type: "object", additionalProperties: false, properties: { title: { type: "string" } } }),
);

describe("validate/jsonschema module", () => {
  it("resolves relative schema paths against deps.root, not process.cwd()", async () => {
    const config = configSchema.parse({ schemas: { "pages.title": "blocks.json" } });
    const instance = boundaryCast<Validator>(
      await module.setup(config, {
        get: () => {
          throw new Error("no contract expected");
        },
        find: () => undefined,
        logger: silentLogger,
        root: dir,
        eventTriggers: [],
      }),
      "host",
    );
    expect(instance.targets()).toEqual(["pages.title"]);
    expect(dir).not.toBe(process.cwd());
    instance.close();
  });

  it("accepts an inline schema object next to a path", () => {
    const config = configSchema.parse({
      schemas: { "pages.title": "blocks.json", "settings.navigation": { type: "array" } },
    });
    expect(config.schemas).toEqual({ "pages.title": "blocks.json", "settings.navigation": { type: "array" } });
    expect(() => configSchema.parse({ schemas: { "pages.title": "" } })).toThrow();
    expect(() => configSchema.parse({ schemas: { "pages.title": 3 } })).toThrow();
  });
});

async function makeInstance(schemas: Record<string, unknown>): Promise<Validator> {
  const config = configSchema.parse({ schemas });
  return boundaryCast<Validator>(
    await module.setup(config, {
      get: () => {
        throw new Error("no contract expected");
      },
      find: () => undefined,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    }),
    "host",
  );
}

function pipeline(...steps: string[]) {
  return definePipeline({ name: "test", steps });
}

const capture: Step = async (ctx: Context) => ok({ ...ctx, result: ctx.payload });

describe("validate/jsonschema steps via runPipeline", () => {
  const bodySchema = {
    type: "object",
    additionalProperties: false,
    properties: { html: { type: "string", format: "html" }, text: { type: "string" } },
    required: ["text"],
  };

  it("check: passes describe().input (additionalProperties: true) and validates payload.body against the registered schema", async () => {
    const validator = await makeInstance({ "pages.body": bodySchema });
    const good = await runPipeline(
      pipeline("validate.check:pages.body"),
      { body: { body: { text: "hi" }, unrelated: "kept" } },
      { modules: [{ module, instance: validator }] },
    );
    expect(good.status).toBe(200);

    const bad = await runPipeline(
      pipeline("validate.check:pages.body"),
      { body: { body: { text: 5 } } },
      { modules: [{ module, instance: validator }] },
    );
    expect(bad.status).toBe(400);
    expect(bad.code).toBe("VALIDATION");
  });

  it("check: names a field the run must leave as it is only where the request sent it", async () => {
    const validator = await makeInstance({ "pages.body": bodySchema });
    const refused = (whole: boolean) =>
      runPipeline(
        pipeline("test.keep", "validate.check:pages.body"),
        { body: { body: { secret: "x" } } },
        {
          modules: [{ module, instance: validator }],
          steps: {
            "test.keep": async (ctx: Context) =>
              ok({ ...ctx, keptFields: { except: ["title"], ...(whole ? { whole: true as const } : {}) } }),
          },
          writes: { "test.keep": ["keptFields"] },
        },
      );
    expect((await refused(false)).details).toMatchObject({ reason: "kept-field", fields: [{ field: "body" }] });
    const stored = await refused(true);
    expect(stored).toMatchObject({ status: 400, details: { reason: "kept-invalid" } });
    expect(`${stored.error ?? ""} ${JSON.stringify(stored.details)}`).not.toMatch(/body|secret/);
  });

  it.each(["validate.check:pages.body", "validate.sanitize:pages.body", "validate.sanitizeHtml:body"])(
    "%s: names no field the run must leave as it is whose stored text cannot be read",
    async (step) => {
      const validator = await makeInstance({
        "pages.body": { type: "string", format: "html", "x-kestrel-rules": ["noEmptyContent"] },
      });
      const run = (except: string[]) =>
        runPipeline(
          pipeline("test.keep", step),
          { body: { body: `<svg><iframe>${"<".repeat(1000)}` } },
          {
            modules: [{ module, instance: validator }],
            steps: {
              "test.keep": async (ctx: Context) => ok({ ...ctx, keptFields: { except, whole: true as const } }),
            },
            writes: { "test.keep": ["keptFields"] },
          },
        );
      expect((await run(["title", "body"])).details).toMatchObject({ reason: "frames-too-complex", field: "body" });
      const refused = await run(["title"]);
      expect(refused).toMatchObject({ status: 400, details: { reason: "kept-invalid" } });
      expect(`${refused.error ?? ""} ${JSON.stringify(refused.details)}`).not.toContain("body");
    },
  );

  it("check: says that a part the schema does not declare is left out, and how the save deletes the stored one", async () => {
    const validator = await makeInstance({
      "pages.body": bodySchema,
      "pages.list": { type: "array", items: bodySchema },
    });
    const errorOf = async (step: string, body: Record<string, unknown>) =>
      (await runPipeline(pipeline(step), { body }, { modules: [{ module, instance: validator }] })).error;
    const wayOut = (parts: string, them: string) =>
      `; ${parts} not declared: leave ${them} out, and where the stored entry holds ${them}, send dropUndeclared with the number the save then names`;
    expect(await errorOf("validate.check:pages.list", { list: [{ text: "a", colour: "red" }] })).toContain(
      wayOut("1 part of it is", "it"),
    );
    expect(
      await errorOf("validate.check:pages.list", {
        list: [
          { text: "a", colour: "red" },
          { text: "b", colour: "blue" },
        ],
      }),
    ).toContain(wayOut("2 parts of it are", "them"));
    expect(await errorOf("validate.check:pages.list", { list: [{ text: 5 }] })).not.toContain("not declared");
    expect(await errorOf("validate.check:pages.body?origin=trash", { body: { text: 5, extra: 1 } })).not.toContain(
      "not declared",
    );
  });

  it("check: names each property the schema does not allow in details.unknownProperties, apart from the messages", async () => {
    const validator = await makeInstance({
      "pages.body": bodySchema,
      "pages.list": { type: "array", items: bodySchema },
    });
    const nested = await runPipeline(
      pipeline("validate.check:pages.list"),
      { body: { list: [{ text: "a", colour: "red" }, { text: "b", colour: "blue", size: 1 }, { text: 5 }] } },
      { modules: [{ module, instance: validator }] },
    );
    expect(nested.status).toBe(400);
    expect(boundaryCast<{ unknownProperties: unknown }>(nested.details, "host").unknownProperties).toEqual([
      { path: "/0", property: "colour" },
      { path: "/1", property: "colour" },
      { path: "/1", property: "size" },
    ]);

    const root = await runPipeline(
      pipeline("validate.check:pages.body"),
      { body: { body: { text: "a", extra: 1 } } },
      { modules: [{ module, instance: validator }] },
    );
    expect(boundaryCast<{ unknownProperties: unknown }>(root.details, "host").unknownProperties).toEqual([
      { path: "/", property: "extra" },
    ]);

    const other = await runPipeline(
      pipeline("validate.check:pages.body"),
      { body: { body: { text: 5 } } },
      { modules: [{ module, instance: validator }] },
    );
    expect(other.status).toBe(400);
    expect(other.details).not.toHaveProperty("unknownProperties");
  });

  it('sanitize: cleans format:"html" positions of the payload field', async () => {
    const validator = await makeInstance({ "pages.body": bodySchema });
    const res = await runPipeline(
      pipeline("validate.sanitize:pages.body", "capture.payload"),
      { body: { body: { text: "hi", html: "<script>alert(1)</script><p>ok</p>" } } },
      { modules: [{ module, instance: validator }], steps: { "capture.payload": capture } },
    );
    expect(res.status).toBe(200);
    const body = boundaryCast<{ body: { html: string } }>(res.result, "host").body;
    expect(body.html).not.toContain("<script>");
    expect(body.html).toContain("<p>ok</p>");
  });

  it("sanitize: leaves a payload without the field alone", async () => {
    const validator = await makeInstance({ "pages.body": bodySchema });
    const res = await runPipeline(
      pipeline("validate.sanitize:pages.body", "capture.payload"),
      { body: { unrelated: "kept" } },
      { modules: [{ module, instance: validator }], steps: { "capture.payload": capture } },
    );
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ unrelated: "kept" });
  });

  it("sanitizeHtml: cleans an arbitrary payload field", async () => {
    const validator = await makeInstance({ "pages.body": bodySchema });
    const res = await runPipeline(
      pipeline("validate.sanitizeHtml:comment", "capture.payload"),
      { body: { comment: "<script>alert(1)</script><p>hi</p>" } },
      { modules: [{ module, instance: validator }], steps: { "capture.payload": capture } },
    );
    expect(res.status).toBe(200);
    const comment = boundaryCast<{ comment: string }>(res.result, "host").comment;
    expect(comment).not.toContain("<script>");
    expect(comment).toContain("<p>hi</p>");
  });

  it("sanitizeHtml: leaves a field that is not a string alone", async () => {
    const validator = await makeInstance({ "pages.body": bodySchema });
    const res = await runPipeline(
      pipeline("validate.sanitizeHtml:comment", "capture.payload"),
      { body: { comment: 5 } },
      { modules: [{ module, instance: validator }], steps: { "capture.payload": capture } },
    );
    expect(res.status).toBe(200);
    expect(res.result).toEqual({ comment: 5 });
  });
});

describe("validate/jsonschema steps: configured field bounds", () => {
  const schemas = {
    "pages.title": { type: ["string", "null"], maxLength: 5 },
    "pages.score": { type: ["number", "null"], minimum: 1, maximum: 10 },
    "pages.tags": { type: ["array", "null"], items: { type: "string" }, maxItems: 2 },
    "pages.gallery": { type: ["array", "null"], items: { type: "string" }, if: { minItems: 1 }, then: { minItems: 2 } },
    "pages.price": { type: ["number", "null"], "x-kestrel-decimals": 2 },
  };

  async function check(arg: string, value: unknown, target = arg) {
    const validator = await makeInstance(schemas);
    return runPipeline(
      pipeline(`validate.check:${arg}`),
      { body: { [target.slice("pages.".length)]: value } },
      { modules: [{ module, instance: validator }] },
    );
  }

  it("refuses a text longer than maxLength and names the field in the message and in details.fields", async () => {
    const refused = await check("pages.title", "too long");
    expect(refused.status).toBe(400);
    expect(refused.code).toBe("VALIDATION");
    expect(refused.error).toContain("pages.title");
    expect(refused.details).toMatchObject({
      fields: [{ field: "title", message: "must NOT have more than 5 characters" }],
    });
    expect((await check("pages.title", "short")).status).toBe(200);
  });

  it("refuses a number outside minimum and maximum on both sides", async () => {
    for (const value of [0, 11]) {
      const refused = await check("pages.score", value);
      expect(refused.status).toBe(400);
      expect(refused.error).toContain("pages.score");
    }
    expect((await check("pages.score", 1)).status).toBe(200);
    expect((await check("pages.score", 10)).status).toBe(200);
  });

  it("refuses a list with more entries than maxItems and passes null", async () => {
    const refused = await check("pages.tags", ["a", "b", "c"]);
    expect(refused.status).toBe(400);
    expect(refused.error).toContain("pages.tags");
    expect(refused.details).toMatchObject({ fields: [{ field: "tags", message: "must NOT have more than 2 items" }] });
    expect((await check("pages.tags", ["a", "b"])).status).toBe(200);
    expect((await check("pages.tags", null)).status).toBe(200);
  });

  it("names a minimum that spares the empty list, and the decimal places, once each in details.fields", async () => {
    const few = await check("pages.gallery", ["a"]);
    expect(few.status).toBe(400);
    expect(few.details).toMatchObject({ fields: [{ field: "gallery", message: "must NOT have fewer than 2 items" }] });
    expect((await check("pages.gallery", [])).status).toBe(200);
    const places = await check("pages.price", 1.239);
    expect(places.status).toBe(400);
    expect(places.details).toMatchObject({
      fields: [{ field: "price", message: "must have at most 2 decimal places" }],
    });
    for (const [target, value] of [
      ["pages.gallery", ["a"]],
      ["pages.price", 1.239],
    ] as const) {
      expect((await check(`${target}?origin=trash`, value, target)).status, target).toBe(200);
    }
  });

  it("passes a stored value over a bound with origin=trash, and refuses one of another type", async () => {
    for (const [target, value] of [
      ["pages.title", "too long"],
      ["pages.score", 11],
      ["pages.tags", ["a", "b", "c"]],
    ] as const) {
      expect((await check(`${target}?origin=trash`, value, target)).status, target).toBe(200);
    }
    const refused = await check("pages.tags?origin=trash", ["a", "b", 3], "pages.tags");
    expect(refused).toMatchObject({
      status: 400,
      code: "VALIDATION",
      details: { problems: [{ path: "/2", message: "must be string" }] },
    });
  });

  it("names the schema and not the argument when none is configured", async () => {
    await expect(check("pages.lead?origin=trash", "text", "pages.lead")).rejects.toThrow(
      'no schema configured for "pages.lead"',
    );
  });
});
