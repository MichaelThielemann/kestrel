import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, it, expect } from "vitest";
import { validateContractTests } from "@michaelthielemann/kestrel-contracts/validate.contract.test";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure, type CoreCode, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, isErr, type Err } from "@michaelthielemann/kestrel/result";
import { createValidator, measure, type Validator } from "./impl.ts";
import module from "./module.ts";
import { sanitize, sanitizeBySchema } from "./sanitize.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

function stubLogger(): Logger & { errors: Array<{ message: string; data?: Record<string, unknown> }> } {
  const errors: Array<{ message: string; data?: Record<string, unknown> }> = [];
  return {
    errors,
    step() {},
    info() {},
    error(message, data) {
      errors.push(data === undefined ? { message } : { message, data });
    },
  };
}

const dir = tempDir("kestrel-schema-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const contractDirs: string[] = [];
afterAll(() => {
  for (const contractDir of contractDirs) rmSync(contractDir, { recursive: true, force: true });
});

validateContractTests(async (schemas) => {
  const contractDir = tempDir("kestrel-schema-contract-");
  contractDirs.push(contractDir);
  const files: Record<string, string> = {};
  for (const [target, schema] of Object.entries(schemas)) {
    const file = `${target}.json`;
    writeFileSync(join(contractDir, file), JSON.stringify(schema));
    files[target] = file;
  }
  return createValidator({ schemas: files, maxDepth: 32, maxNodes: 20_000 }, contractDir, stubLogger());
});

const blocks = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    blocks: {
      type: "array",
      items: {
        oneOf: [
          {
            type: "object",
            properties: { type: { const: "hero" }, title: { type: "string", minLength: 1 }, image: { type: "string" } },
            required: ["type", "title"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { type: { const: "text" }, html: { type: "string", format: "html" } },
            required: ["type", "html"],
            additionalProperties: false,
          },
        ],
      },
    },
  },
  required: ["blocks"],
  additionalProperties: false,
};
writeFileSync(join(dir, "blocks.json"), JSON.stringify(blocks));
writeFileSync(join(dir, "broken.json"), "{ not json");
writeFileSync(join(dir, "invalid.json"), JSON.stringify({ type: "nonsense" }));

const config = { schemas: { "pages.body": "blocks.json" }, maxDepth: 5, maxNodes: 50 };

const EVIL = "<img src=x onerror=alert(1)><script>alert(2)</script>ok";
const CLEAN = '<img src="x" />ok';

describe("sanitizeBySchema branch selection", () => {
  const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });
  const html = { type: "string", format: "html" };

  it("sanitizes an optional field, whose schema is an anyOf wrapper without a discriminator", () => {
    const root = { type: "object", properties: { required: html, optional: nullable(html) } };
    expect(sanitizeBySchema(root, { required: EVIL, optional: EVIL })).toEqual({ required: CLEAN, optional: CLEAN });
  });

  it("reaches html inside an optional repeater", () => {
    const item = { type: "object", properties: { body: nullable(html) } };
    const root = { type: "object", properties: { rows: nullable({ type: "array", items: item }) } };
    expect(sanitizeBySchema(root, { rows: [{ body: EVIL }] })).toEqual({ rows: [{ body: CLEAN }] });
  });

  it("picks a branch whose type is a list of names and keeps a format next to a $ref", () => {
    const root = {
      type: "object",
      properties: {
        listed: { anyOf: [{ type: "number" }, { type: ["string", "null"], format: "html" }] },
        referenced: { $ref: "#/$defs/text", format: "html" },
      },
      $defs: { text: { type: "string" } },
    };
    expect(sanitizeBySchema(root, { listed: EVIL, referenced: EVIL })).toEqual({ listed: CLEAN, referenced: CLEAN });
  });

  it("leaves a null value alone", () => {
    const root = { type: "object", properties: { optional: nullable(html) } };
    expect(sanitizeBySchema(root, { optional: null })).toEqual({ optional: null });
  });

  it("still selects a tagged union by properties.type.const and cleans a value with no matching tag as every branch says", () => {
    const root = {
      type: "object",
      properties: {
        block: {
          oneOf: [
            { type: "object", properties: { type: { const: "text" }, html } },
            { type: "object", properties: { type: { const: "hero" }, title: { type: "string" } } },
          ],
        },
      },
    };
    expect(sanitizeBySchema(root, { block: { type: "text", html: EVIL } })).toEqual({
      block: { type: "text", html: CLEAN },
    });
    expect(sanitizeBySchema(root, { block: { type: "unknown", html: EVIL } })).toEqual({
      block: { type: "unknown", html: CLEAN },
    });
  });
});

describe("validate/jsonschema", () => {
  it("drops the failed null branch of a nullable union when a deeper problem explains the failure", async () => {
    const schema = {
      type: "object",
      properties: {
        rows: {
          anyOf: [
            {
              type: "array",
              items: {
                type: "object",
                required: ["link"],
                properties: { link: { anyOf: [{ type: "object" }, { type: "null" }] } },
              },
            },
            { type: "null" },
          ],
        },
      },
    };
    writeFileSync(join(dir, "rows.json"), JSON.stringify(schema));
    const validator = await createValidator({ ...config, schemas: { "docs.rows": "rows.json" } }, dir, stubLogger());
    const missing = validator.check("docs.rows", { rows: [{}] });
    expect(missing.ok).toBe(false);
    expect(missing.problems).toEqual([{ path: "/rows/0", message: "must have required property 'link'" }]);
    const wrongType = validator.check("docs.rows", { rows: "nope" });
    expect(wrongType.ok).toBe(false);
    expect(wrongType.problems.map((p) => p.path)).toEqual(["/rows", "/rows"]);
  });

  it("rejects non-object values against a discriminated oneOf whose branches omit type", async () => {
    const nav = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { link: { $ref: "#/$defs/link" } },
      $defs: {
        link: {
          oneOf: [
            {
              properties: { type: { const: "internal" }, ref: { type: "string" } },
              required: ["ref"],
              additionalProperties: false,
            },
            {
              properties: { type: { const: "external" }, url: { type: "string" } },
              required: ["url"],
              additionalProperties: false,
            },
          ],
        },
      },
    };
    writeFileSync(join(dir, "nav.json"), JSON.stringify(nav));
    const v = await createValidator({ ...config, schemas: { "settings.navigation": "nav.json" } }, dir, stubLogger());
    expect(v.check("settings.navigation", { link: { type: "internal", ref: "kestrel:pages:1" } })).toEqual({
      ok: true,
      problems: [],
    });
    for (const value of [null, "x", 5, true, []]) {
      expect(v.check("settings.navigation", { link: value }).ok, JSON.stringify(value)).toBe(false);
    }
    expect(v.check("settings.navigation", { link: {} }).ok).toBe(false);
  });

  it("accepts valid block trees and reports problems with paths", async () => {
    const v = await createValidator(config, dir, stubLogger());
    expect(v.targets()).toEqual(["pages.body"]);
    expect(
      v.check("pages.body", {
        blocks: [
          { type: "hero", title: "Hi" },
          { type: "text", html: "<p>x</p>" },
        ],
      }),
    ).toEqual({ ok: true, problems: [] });
    const bad = v.check("pages.body", {
      blocks: [{ type: "hero" }, { type: "video" }, { type: "text", html: "x", extra: true }],
      extra: 1,
    });
    expect(bad.ok).toBe(false);
    const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
    expect([...bad.problems].sort(byPath)).toEqual(
      [
        { path: "/", message: 'unexpected property "extra"' },
        { path: "/blocks/0", message: "must have required property 'title'" },
        { path: "/blocks/1/type", message: 'unknown type "video"' },
        { path: "/blocks/2", message: 'unexpected property "extra"' },
      ].sort(byPath),
    );
    expect(() => v.check("nope.x", {})).toThrow(/no schema/);
  });

  it("inspect: lists the unknown properties with the object that carries each, and check stays the plain verdict", async () => {
    const v = await createValidator(config, dir, stubLogger());
    const value = { blocks: [{ type: "hero" }, { type: "text", html: "x", extra: true }], extra: 1 };
    const inspected = v.inspect("pages.body", value);
    expect([...inspected.unknownProperties].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "/", property: "extra" },
      { path: "/blocks/1", property: "extra" },
    ]);
    expect(inspected.problems).toEqual(v.check("pages.body", value).problems);
    expect(v.check("pages.body", value)).not.toHaveProperty("unknownProperties");
    expect(v.inspect("pages.body", { blocks: [{ type: "text", html: "x" }] })).toEqual({
      ok: true,
      problems: [],
      unknownProperties: [],
    });
  });

  it("inspect: names a key refused inside a discriminated union, but not one an anyOf or plain oneOf branch refused", async () => {
    const closed = { type: "object", properties: { a: { type: "string" } }, additionalProperties: false };
    const tagged = (tag: string) => ({
      type: "object",
      properties: { type: { const: tag }, props: closed },
      required: ["type"],
    });
    const v = await createValidator(
      {
        ...config,
        schemas: {
          "docs.blocks": { type: "array", items: { oneOf: [tagged("a"), tagged("b")] } },
          "docs.either": { type: "array", items: { anyOf: [closed, { type: "string" }] } },
          "docs.plain": { type: "array", items: { oneOf: [closed, { type: "object", required: ["z"] }] } },
        },
      },
      dir,
      stubLogger(),
    );
    expect(v.inspect("docs.blocks", [{ type: "a", props: { b: 1 } }]).unknownProperties).toEqual([
      { path: "/0/props", property: "b" },
    ]);
    const either = v.inspect("docs.either", [{ c: 1 }]);
    expect(either.ok).toBe(false);
    expect(either.unknownProperties).toEqual([]);
    const plain = v.inspect("docs.plain", [{ c: 1 }]);
    expect(plain.ok).toBe(false);
    expect(plain.unknownProperties).toEqual([]);
  });

  it("limits nesting depth and node count", async () => {
    const v = await createValidator(config, dir, stubLogger());
    let deep: unknown = "x";
    for (let i = 0; i < 10; i++) deep = [deep];
    expect(v.check("pages.body", { blocks: [{ type: "text", html: "x" }], deep }).problems[0]?.message).toMatch(
      /nesting deeper than 5/,
    );
    const many = { blocks: Array.from({ length: 30 }, () => ({ type: "text", html: "x" })) };
    expect(v.check("pages.body", many).problems[0]?.message).toMatch(/more than 50 nodes/);
    expect(measure({ a: [1, { b: 2 }] })).toEqual({ depth: 3, nodes: 5, pathCharacters: 16 });
  });

  it("rejects a payload nested far deeper than maxDepth with VALIDATION instead of overflowing the stack", async () => {
    const v = await createValidator(config, dir, stubLogger());
    let deep: unknown = "x";
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(measure(deep)).toEqual({ depth: 100_000, nodes: 100_001, pathCharacters: 10_000_100_000 });
    expect(v.check("pages.body", deep)).toEqual({
      ok: false,
      problems: [
        {
          path: "/",
          message: "nesting deeper than 5; take out lists and objects that only wrap others, or raise maxDepth",
        },
      ],
    });

    const ctx: Context = {
      runId: "test",
      trigger: { kind: "http", name: "t" },
      payload: { body: deep },
      body: {},
      query: {},
      params: {},
      headers: {},
      files: [],
      fail(
        codeOrError: CoreCode | KestrelError,
        message?: string,
        details?: Record<string, unknown>,
      ): Err<KestrelError> {
        return typeof codeOrError !== "string"
          ? err(codeOrError)
          : err(failure(codeOrError, message ?? "", details === undefined ? {} : { details }));
      },
      done() {
        throw new Error("done called");
      },
    };
    const check = module.steps!(v).check("pages.body");
    const result = await check(ctx);
    if (!isErr(result)) throw new Error("expected an Err");
    expect(result.error.code).toBe("VALIDATION");
    expect(result.error.message).toBe(
      "pages.body: / nesting deeper than 5; take out lists and objects that only wrap others, or raise maxDepth",
    );
    expect(result.error.details).toEqual({
      problems: [
        {
          path: "/",
          message: "nesting deeper than 5; take out lists and objects that only wrap others, or raise maxDepth",
        },
      ],
      fields: [
        {
          field: "body",
          message: "nesting deeper than 5; take out lists and objects that only wrap others, or raise maxDepth",
        },
      ],
    });
  });

  it("fails loudly on unreadable or invalid schemas and bad targets", async () => {
    await expect(
      createValidator({ ...config, schemas: { "pages.body": "missing.json" } }, dir, stubLogger()),
    ).rejects.toThrow(/cannot read schema/);
    await expect(
      createValidator({ ...config, schemas: { "pages.body": "broken.json" } }, dir, stubLogger()),
    ).rejects.toThrow(/cannot read schema/);
    await expect(
      createValidator({ ...config, schemas: { "pages.body": "invalid.json" } }, dir, stubLogger()),
    ).rejects.toThrow(/invalid schema/);
    await expect(createValidator({ ...config, schemas: { body: "blocks.json" } }, dir, stubLogger())).rejects.toThrow(
      /must look like/,
    );
  });

  it("sanitizes html only at format:html positions, those of a block no schema describes any more included, keeping kestrel: links", async () => {
    const v = await createValidator(config, dir, stubLogger());
    const dirty =
      '<p onclick="x()">Hi <a href="kestrel:pages:abc" target="_blank">link</a><script>alert(1)</script><img src="javascript:evil()"><a href="https://ok.example">ok</a></p>';
    const out = boundaryCast<{ blocks: Array<Record<string, string>> }>(
      v.sanitize("pages.body", {
        blocks: [
          { type: "hero", title: dirty },
          { type: "text", html: dirty },
          { type: "video", html: dirty },
        ],
      }),
      "json",
    );
    expect(out.blocks[0]?.title).toBe(dirty);
    expect(out.blocks[1]?.html).toBe(
      '<p>Hi <a href="kestrel:pages:abc" target="_blank" rel="noopener noreferrer">link</a><img /><a href="https://ok.example">ok</a></p>',
    );
    expect(out.blocks[2]?.html).toBe(out.blocks[1]?.html);
    expect(sanitize('<div data-kestrel-broken="pages:1"><a href="#" data-kestrel-broken="pages:1">x</a></div>')).toBe(
      '<div><a href="#" data-kestrel-broken="pages:1">x</a></div>',
    );
    expect(sanitize("<b>ok</b><iframe src=x></iframe>")).toBe("<b>ok</b>");
  });

  async function waitUntil(check: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (check()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return check();
  }

  it("reloads a changed schema file when watch is enabled, keeping the old schema on a broken update", async () => {
    const watchDir = tempDir("kestrel-schema-watch-");
    const schemaPath = join(watchDir, "watched.json");
    const original = {
      type: "object",
      properties: { html: { type: "string" } },
      required: ["html"],
      additionalProperties: false,
    };
    writeFileSync(schemaPath, JSON.stringify(original));
    const logger = stubLogger();
    let v: Awaited<ReturnType<typeof createValidator>> | undefined;
    try {
      v = await createValidator(
        { schemas: { "pages.body": "watched.json" }, maxDepth: 5, maxNodes: 50, watch: true },
        watchDir,
        logger,
      );
      expect(v.check("pages.body", { html: "x", extra: 1 })).toEqual({
        ok: false,
        problems: [{ path: "/", message: 'unexpected property "extra"' }],
      });

      const updated = {
        type: "object",
        properties: { html: { type: "string" } },
        required: ["html"],
        additionalProperties: true,
      };
      writeFileSync(schemaPath, JSON.stringify(updated));
      expect(await waitUntil(() => v!.check("pages.body", { html: "x", extra: 1 }).ok, 2000)).toBe(true);

      writeFileSync(schemaPath, "{ not json");
      expect(await waitUntil(() => logger.errors.length > 0, 2000)).toBe(true);
      expect(v.check("pages.body", { html: "x", extra: 1 })).toEqual({ ok: true, problems: [] });
      expect(logger.errors[0]?.message).toMatch(/^validate\/jsonschema:/);
    } finally {
      v?.close();
      rmSync(watchDir, { recursive: true, force: true });
    }
  });

  it("picks up an atomic rename-over-file write, twice in a row", async () => {
    const watchDir = tempDir("kestrel-schema-rename-");
    const schemaPath = join(watchDir, "watched.json");
    writeFileSync(
      schemaPath,
      JSON.stringify({
        type: "object",
        properties: { html: { type: "string" } },
        required: ["html"],
        additionalProperties: false,
      }),
    );
    let v: Awaited<ReturnType<typeof createValidator>> | undefined;
    try {
      v = await createValidator(
        { schemas: { "pages.body": "watched.json" }, maxDepth: 5, maxNodes: 50, watch: true },
        watchDir,
        stubLogger(),
      );
      expect(v.check("pages.body", { html: "x", extra: 1 }).ok).toBe(false);

      const tmpPath = join(watchDir, "watched.json.tmp");
      writeFileSync(
        tmpPath,
        JSON.stringify({
          type: "object",
          properties: { html: { type: "string" } },
          required: ["html"],
          additionalProperties: true,
        }),
      );
      renameSync(tmpPath, schemaPath);
      expect(await waitUntil(() => v!.check("pages.body", { html: "x", extra: 1 }).ok, 2000)).toBe(true);

      writeFileSync(
        tmpPath,
        JSON.stringify({
          type: "object",
          properties: { html: { type: "string" } },
          required: ["html"],
          additionalProperties: false,
        }),
      );
      renameSync(tmpPath, schemaPath);
      expect(await waitUntil(() => !v!.check("pages.body", { html: "x", extra: 1 }).ok, 2000)).toBe(true);
    } finally {
      v?.close();
      rmSync(watchDir, { recursive: true, force: true });
    }
  });

  it("two boots keep their own schemas; the first instance's step factories still resolve against it", async () => {
    const deps: Deps = {
      get: () => {
        throw new Error("not needed");
      },
      find: () => undefined,
      logger: stubLogger(),
      root: dir,
      eventTriggers: [],
    };
    const schemaPath = "blocks.json";
    const first = boundaryCast<Validator>(
      await module.setup(module.configSchema.parse({ schemas: { "pages.a": schemaPath } }), deps),
      "host",
    );
    const second = boundaryCast<Validator>(
      await module.setup(module.configSchema.parse({ schemas: { "pages.b": schemaPath } }), deps),
      "host",
    );
    try {
      const check = module.steps!(first).check as (arg: string) => unknown;
      expect(() => check("pages.a")).not.toThrow();
      expect(() => check("pages.b")).toThrow(/no schema/);
    } finally {
      first.close();
      second.close();
    }
  });
});

describe("inline schemas", () => {
  it("validates and sanitizes an inline schema exactly like a file schema", async () => {
    const file = join(dir, "inline-twin.json");
    writeFileSync(file, JSON.stringify(blocks));
    const v = await createValidator(
      { schemas: { "pages.body": blocks, "posts.body": file }, maxDepth: 32, maxNodes: 20_000 },
      dir,
      stubLogger(),
    );
    expect(v.targets()).toEqual(["pages.body", "posts.body"]);
    const bad = { blocks: [{ type: "hero", title: "" }, { type: "nope" }] };
    expect(v.check("pages.body", bad)).toEqual(v.check("posts.body", bad));
    expect(v.check("pages.body", bad).ok).toBe(false);
    expect(v.check("pages.body", { blocks: [{ type: "hero", title: "Hi" }] }).ok).toBe(true);
    expect(v.check("pages.body", { blocks: [null] }).problems).toEqual(
      v.check("posts.body", { blocks: [null] }).problems,
    );
    const dirty = { blocks: [{ type: "text", html: '<p onclick="x()">Hi <script>1</script></p>' }] };
    expect(v.sanitize("pages.body", dirty)).toEqual(v.sanitize("posts.body", dirty));
    expect(v.sanitize("pages.body", dirty)).toEqual({ blocks: [{ type: "text", html: "<p>Hi </p>" }] });
    v.close();
  });

  it("does not let the caller's later edits leak into the compiled schema", async () => {
    const schema: Record<string, unknown> = {
      type: "object",
      properties: { n: { type: "number" } },
      additionalProperties: false,
    };
    const v = await createValidator(
      { schemas: { "pages.meta": schema }, maxDepth: 32, maxNodes: 20_000 },
      dir,
      stubLogger(),
    );
    boundaryCast<Record<string, unknown>>(schema.properties, "json").n = { type: "string" };
    expect(v.check("pages.meta", { n: 1 }).ok).toBe(true);
    v.close();
  });

  it("rejects an invalid inline schema at boot and ignores inline entries when watching", async () => {
    await expect(
      createValidator(
        { schemas: { "pages.body": { type: "nonsense" } }, maxDepth: 32, maxNodes: 20_000 },
        dir,
        stubLogger(),
      ),
    ).rejects.toThrow(/invalid inline schema for pages.body/);
    const logger = stubLogger();
    const v = await createValidator(
      { schemas: { "pages.body": blocks }, maxDepth: 32, maxNodes: 20_000, watch: true },
      dir,
      logger,
    );
    expect(v.targets()).toEqual(["pages.body"]);
    expect(logger.errors).toEqual([]);
    v.close();
  });
});

describe("sanitize: element ids", () => {
  it.each(["__NUXT_DATA__", "__nuxt", "_private", "1-intro", "-x", "a b", "a:b", "ä-umlaut", `a${"b".repeat(64)}`])(
    "drops the id %j and keeps the element",
    (id) => {
      expect(sanitize(`<div id="${id}">Text</div>`)).toBe("<div>Text</div>");
    },
  );

  it("keeps an id that starts with a letter and uses letters, digits, hyphens and underscores", () => {
    expect(sanitize('<h2 id="team-2026_de">Team</h2><p><a href="#team-2026_de" id="Back">up</a></p>')).toBe(
      '<h2 id="team-2026_de">Team</h2><p><a href="#team-2026_de" id="Back">up</a></p>',
    );
  });

  it("keeps the rel it adds to a link opening a new tab while dropping a bad id on it", () => {
    expect(sanitize('<a href="https://ok.example" target="_blank" id="__x">ok</a>')).toBe(
      '<a href="https://ok.example" target="_blank" rel="noopener noreferrer">ok</a>',
    );
  });
});

describe("x-kestrel-ascending", () => {
  const range = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: "object",
    properties: { from: {}, to: {}, mid: {} },
    "x-kestrel-ascending": ["from", "to"],
    ...extra,
  });
  const make = (schema: Record<string, unknown>): Promise<Validator> =>
    createValidator({ schemas: { "docs.range": schema }, maxDepth: 32, maxNodes: 20_000 }, dir, stubLogger());

  it("accepts ascending and equal numbers and rejects a smaller later number", async () => {
    const v = await make(range());
    expect(v.check("docs.range", { from: 1, to: 2 }).ok).toBe(true);
    expect(v.check("docs.range", { from: 2, to: 2 }).ok).toBe(true);
    expect(v.check("docs.range", { from: 3, to: 2 }).ok).toBe(false);
    expect(v.check("docs.range", { from: -1.5, to: -2 }).ok).toBe(false);
  });

  it("compares HH:mm strings by code unit", async () => {
    const v = await make(range());
    expect(v.check("docs.range", { from: "08:30", to: "17:00" }).ok).toBe(true);
    expect(v.check("docs.range", { from: "09:00", to: "09:00" }).ok).toBe(true);
    expect(v.check("docs.range", { from: "17:00", to: "08:30" }).ok).toBe(false);
    expect(v.check("docs.range", { from: "b", to: "B" }).ok).toBe(false);
  });

  it("does not compare missing or null values", async () => {
    const v = await make(range());
    expect(v.check("docs.range", { from: 5 }).ok).toBe(true);
    expect(v.check("docs.range", { to: 5 }).ok).toBe(true);
    expect(v.check("docs.range", { from: null, to: 1 }).ok).toBe(true);
    expect(v.check("docs.range", { from: 5, to: null }).ok).toBe(true);
    expect(v.check("docs.range", {}).ok).toBe(true);
  });

  it("does not compare values of different types", async () => {
    const v = await make(range());
    expect(v.check("docs.range", { from: 5, to: "1" }).ok).toBe(true);
    expect(v.check("docs.range", { from: "9", to: 1 }).ok).toBe(true);
    expect(v.check("docs.range", { from: true, to: false }).ok).toBe(true);
  });

  it("compares every adjacent pair of three properties", async () => {
    const v = await make(range({ "x-kestrel-ascending": ["from", "mid", "to"] }));
    expect(v.check("docs.range", { from: 1, mid: 2, to: 3 }).ok).toBe(true);
    expect(v.check("docs.range", { from: 1, mid: 3, to: 2 })).toEqual({
      ok: false,
      problems: [{ path: "/to", message: 'must not be smaller than "mid"' }],
    });
    expect(v.check("docs.range", { from: 1, mid: null, to: 0 }).ok).toBe(true);
    const both = v.check("docs.range", { from: 3, mid: 2, to: 1 });
    expect(both.problems.map((p) => p.path)).toEqual(["/mid", "/to"]);
  });

  it("reports the path of the later property and names the earlier one", async () => {
    const v = await make(range());
    expect(v.check("docs.range", { from: 3, to: 2 })).toEqual({
      ok: false,
      problems: [{ path: "/to", message: 'must not be smaller than "from"' }],
    });
  });

  it("applies inside nested objects and array items", async () => {
    const v = await make({
      type: "object",
      properties: {
        days: { type: "array", items: { type: "object", "x-kestrel-ascending": ["open", "close"] } },
        hours: range(),
      },
    });
    expect(
      v.check("docs.range", {
        days: [
          { open: "08:00", close: "12:00" },
          { open: "13:00", close: "09:00" },
        ],
      }).problems,
    ).toEqual([{ path: "/days/1/close", message: 'must not be smaller than "open"' }]);
    expect(v.check("docs.range", { hours: { from: 2, to: 1 } }).problems).toEqual([
      { path: "/hours/to", message: 'must not be smaller than "from"' },
    ]);
  });

  it("rejects an invalid keyword value when the schema compiles", async () => {
    await expect(make(range({ "x-kestrel-ascending": ["from"] }))).rejects.toThrow(/invalid inline schema/);
    await expect(make(range({ "x-kestrel-ascending": [] }))).rejects.toThrow(/invalid inline schema/);
    await expect(make(range({ "x-kestrel-ascending": ["from", 2] }))).rejects.toThrow(/invalid inline schema/);
    await expect(make(range({ "x-kestrel-ascending": "from" }))).rejects.toThrow(/invalid inline schema/);
  });
});

describe("format timezone", () => {
  const make = (): Promise<Validator> =>
    createValidator(
      { schemas: { "docs.zone": { type: ["string", "null"], format: "timezone" } }, maxDepth: 32, maxNodes: 20_000 },
      dir,
      stubLogger(),
    );

  it.each(["Europe/Berlin", "America/New_York", "UTC", "Asia/Kolkata", "Europe/Kiev", "Etc/GMT+5"])(
    "accepts %j",
    async (zone) => {
      const v = await make();
      expect(v.check("docs.zone", zone).ok).toBe(true);
    },
  );

  it.each([
    "",
    " Europe/Berlin",
    "Europe/Berlin ",
    "Mars/Olympus",
    "europe",
    "+02:00",
    "12",
    "europe/berlin",
    "EUROPE/BERLIN",
    "utc",
    "Utc",
    "america/new_york",
  ])("refuses %j", async (zone) => {
    const v = await make();
    const result = v.check("docs.zone", zone);
    expect(result.ok).toBe(false);
    expect(result.problems[0]?.path).toBe("/");
  });

  it("ignores null and leaves a non-string to the type", async () => {
    const v = await make();
    expect(v.check("docs.zone", null).ok).toBe(true);
    expect(v.check("docs.zone", 5).ok).toBe(false);
  });

  it("validates a property inside an object", async () => {
    const v = await createValidator(
      {
        schemas: { "docs.o": { type: "object", properties: { zone: { type: "string", format: "timezone" } } } },
        maxDepth: 32,
        maxNodes: 20_000,
      },
      dir,
      stubLogger(),
    );
    expect(v.check("docs.o", { zone: "Europe/Berlin" }).ok).toBe(true);
    expect(v.check("docs.o", { zone: "Nowhere" }).problems.map((p) => p.path)).toEqual(["/zone"]);
  });
});

describe("a refusal without a failed keyword of its own", () => {
  it("names oneOf when more than one alternative matches", async () => {
    const validator = await createValidator(
      { ...config, schemas: { "docs.rows": { oneOf: [{ type: "object" }, { type: "object" }] } } },
      dir,
      stubLogger(),
    );
    expect(validator.check("docs.rows", {}).problems).toEqual([
      { path: "/", message: "does not match the schema: more than one alternative of oneOf matches" },
    ]);
  });

  it("names it at the value it judges, also behind a condition and beside another problem", async () => {
    const either = { oneOf: [{ required: ["a"] }, { required: ["b"] }] };
    const problem = { path: "/row", message: "does not match the schema: more than one alternative of oneOf matches" };
    const both = { row: { a: 1, b: 1 } };
    const count = { type: "number" };
    for (const row of [either, { if: { required: ["a"] }, then: either }, { if: { required: ["c"] }, else: either }]) {
      const validator = await createValidator(
        { ...config, schemas: { "docs.body": { type: "object", properties: { row, count } } } },
        dir,
        stubLogger(),
      );
      expect(validator.check("docs.body", both).problems).toEqual([problem]);
      expect(validator.check("docs.body", { ...both, count: "1" }).problems).toEqual([
        problem,
        { path: "/count", message: "must be number" },
      ]);
    }
  });

  it("does not name oneOf when no alternative matches", async () => {
    const validator = await createValidator(
      { ...config, schemas: { "docs.rows": { oneOf: [{ type: "string" }, { type: "number" }] } } },
      dir,
      stubLogger(),
    );
    expect(validator.check("docs.rows", {}).problems).toEqual([
      { path: "/", message: "must be string" },
      { path: "/", message: "must be number" },
    ]);
  });
});
