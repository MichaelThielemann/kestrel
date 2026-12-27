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

const EVIL = '<p onclick="alert(1)">ok<script>alert(2)</script></p>';
const CLEAN = "<p>ok</p>";
const PLAIN = "a <b c";
const html = { type: "string", format: "html" };
const text = { type: "string" };

type Schema = Record<string, unknown>;

interface Form {
  form: string;
  schema: Schema;
  sent: unknown;
  stored: unknown;
}

const BLOCKS = Array.from({ length: 60 }, (_, index) => `block${index}`);
const block = (kind: string, index: number): Schema => ({
  type: "object",
  properties: {
    kind: { const: kind },
    text: index % 2 === 0 ? html : text,
    children: { type: "array", items: { oneOf: BLOCKS.map((name) => ({ $ref: `#/$defs/${name}` })) } },
  },
  required: ["kind"],
});

const FORMS: Record<string, Form> = {
  allOf: {
    form: "a member of allOf",
    schema: { allOf: [{ type: "object" }, { properties: { text: html } }] },
    sent: { text: EVIL },
    stored: { text: CLEAN },
  },
  allOfText: {
    form: "allOf at the text itself",
    schema: { type: "string", allOf: [{ format: "html" }] },
    sent: EVIL,
    stored: CLEAN,
  },
  prefixItems: {
    form: "prefixItems",
    schema: { type: "array", prefixItems: [text, html] },
    sent: [PLAIN, EVIL],
    stored: [PLAIN, CLEAN],
  },
  restItems: {
    form: "items behind prefixItems, which leave the first entry plain",
    schema: { type: "array", prefixItems: [text], items: html },
    sent: [PLAIN, EVIL, EVIL],
    stored: [PLAIN, CLEAN, CLEAN],
  },
  patterned: {
    form: "patternProperties",
    schema: { type: "object", patternProperties: { "^text_[a-z]+$": html } },
    sent: { text_a: EVIL, note: PLAIN },
    stored: { text_a: CLEAN, note: PLAIN },
  },
  patternedRest: {
    form: "additionalProperties beside patternProperties, whose members stay plain",
    schema: { type: "object", patternProperties: { "^plain_": text }, additionalProperties: html },
    sent: { plain_a: PLAIN, other: EVIL },
    stored: { plain_a: PLAIN, other: CLEAN },
  },
  prototypeName: {
    form: "additionalProperties for a member named like a method of every object",
    schema: { type: "object", properties: { title: text }, additionalProperties: html },
    sent: { constructor: EVIL, toString: EVIL },
    stored: { constructor: CLEAN, toString: CLEAN },
  },
  secondText: {
    form: "the second branch for a text",
    schema: { anyOf: [{ type: "string", maxLength: 3 }, html] },
    sent: EVIL,
    stored: CLEAN,
  },
  secondObject: {
    form: "the second branch for an object",
    schema: {
      oneOf: [
        { type: "object", properties: { title: text }, required: ["title"] },
        { type: "object", properties: { text: html }, required: ["text"] },
      ],
    },
    sent: { text: EVIL },
    stored: { text: CLEAN },
  },
  nestedUnion: {
    form: "a union in a branch that names no type",
    schema: { anyOf: [{ anyOf: [html, { type: "number" }] }, { type: "null" }] },
    sent: EVIL,
    stored: CLEAN,
  },
  besideUnion: {
    form: "properties beside a union",
    schema: {
      type: "object",
      properties: { text: html, title: text },
      anyOf: [{ required: ["text"] }, { required: ["title"] }],
    },
    sent: { text: EVIL },
    stored: { text: CLEAN },
  },
  bothUnions: {
    form: "anyOf beside oneOf",
    schema: { type: "object", oneOf: [{ type: "object" }], anyOf: [{ properties: { text: html } }] },
    sent: { text: EVIL },
    stored: { text: CLEAN },
  },
  untaggedValue: {
    form: "a union by type for a value that names no type",
    schema: { oneOf: [{ type: "object", properties: { type: { const: "text" }, html } }, { type: "string" }] },
    sent: { html: EVIL },
    stored: { html: CLEAN },
  },
  untaggedSingle: {
    form: "an optional object whose type is not required",
    schema: { anyOf: [{ type: "object", properties: { type: { const: "text" }, html } }, { type: "null" }] },
    sent: { html: EVIL },
    stored: { html: CLEAN },
  },
  besideRef: {
    form: "the target of a $ref that has properties beside it",
    schema: {
      $ref: "#/$defs/base",
      properties: { title: text },
      $defs: { base: { type: "object", properties: { text: html } } },
    },
    sent: { text: EVIL },
    stored: { text: CLEAN },
  },
  rootRef: {
    form: "a $ref to the whole schema",
    schema: { type: "object", properties: { text: html, child: { $ref: "#" } } },
    sent: { child: { child: { text: EVIL } } },
    stored: { child: { child: { text: CLEAN } } },
  },
  listRef: {
    form: "a $ref through a list",
    schema: {
      type: "object",
      properties: { a: { anyOf: [html, { type: "null" }] }, b: { $ref: "#/properties/a/anyOf/0" } },
    },
    sent: { b: EVIL },
    stored: { b: CLEAN },
  },
  anchorRef: {
    form: "a $ref to an anchor",
    schema: { type: "object", properties: { text: { $ref: "#rich" } }, $defs: { rich: { $anchor: "rich", ...html } } },
    sent: { text: EVIL },
    stored: { text: CLEAN },
  },
  embedded: {
    form: "a $ref inside a part with an $id of its own",
    schema: {
      type: "object",
      properties: { card: { $ref: "#/$defs/card" } },
      $defs: {
        note: text,
        card: {
          $id: "https://example.org/embedded.json",
          type: "object",
          properties: { text: { $ref: "#/$defs/note" } },
          $defs: { note: html },
        },
      },
    },
    sent: { card: { text: EVIL } },
    stored: { card: { text: CLEAN } },
  },
  emptyPointer: {
    form: "a $ref to #/, which the validator reads as the whole schema, beside a part without a name",
    schema: { type: "object", properties: { text: html, child: { $ref: "#/" } }, "": { type: "object" } },
    sent: { child: { text: EVIL } },
    stored: { child: { text: CLEAN } },
  },
  markedTag: {
    form: "a branch the value only matches once its marked type is cleaned",
    schema: {
      type: "object",
      anyOf: [
        { properties: { type: { const: "text" }, text: html } },
        { properties: { type: { ...html, minLength: 9 }, text } },
      ],
    },
    sent: { type: "te<script></script>xt", text: EVIL },
    stored: { type: "text", text: CLEAN },
  },
  taggedText: {
    form: "the plain text of a branch told apart by an enum",
    schema: {
      type: "object",
      oneOf: [
        { properties: { kind: { enum: ["rich"] }, text: html }, required: ["kind"] },
        { properties: { kind: { enum: ["plain"] }, text }, required: ["kind"] },
      ],
    },
    sent: { kind: "plain", text: PLAIN },
    stored: { kind: "plain", text: PLAIN },
  },
  nestedBlocks: {
    form: "60 kinds of blocks that hold each other",
    schema: {
      $ref: "#/$defs/block0",
      $defs: Object.fromEntries(BLOCKS.map((kind, index) => [kind, block(kind, index)])),
    },
    sent: { kind: "block0", children: [{ kind: "block1", text: PLAIN, children: [{ kind: "block2", text: EVIL }] }] },
    stored: {
      kind: "block0",
      children: [{ kind: "block1", text: PLAIN, children: [{ kind: "block2", text: CLEAN }] }],
    },
  },
};

const REFUSED: Record<string, Schema> = {
  "#/then": { type: "object", if: { required: ["text"] }, then: { properties: { text: html } } },
  "#/else": { type: "object", if: { required: ["title"] }, else: { properties: { text: html } } },
  "#/if": { type: "object", if: { properties: { text: html } }, then: { required: ["text"] } },
  "#/not": { type: "object", not: { properties: { text: html }, required: ["text", "title"] } },
  "#/dependentSchemas/text": { type: "object", dependentSchemas: { text: { properties: { text: html } } } },
  "#/dependencies/text": { type: "object", dependencies: { text: { properties: { text: html } } } },
  "#/contains": { type: "array", contains: html },
  "#/unevaluatedProperties": { type: "object", properties: { title: text }, unevaluatedProperties: html },
  "#/unevaluatedItems": { type: "array", prefixItems: [text], unevaluatedItems: html },
  "#/propertyNames": { type: "object", propertyNames: html },
  "#/x-parts": { type: "object", "x-parts": { "any name": [{ properties: { text: html } }] } },
  "#/properties/card/$ref": {
    type: "object",
    properties: { card: { $ref: "https://example.org/card.json" } },
    $defs: { card: { $id: "https://example.org/card.json", type: "object", properties: { text: html } } },
  },
  "#/$defs/enum/properties/text/$ref": {
    type: "object",
    properties: { card: { $ref: "#/$defs/enum" } },
    $defs: {
      note: html,
      enum: {
        $id: "https://example.org/enum.json",
        type: "object",
        properties: { text: { $ref: "#/$defs/note" } },
        $defs: { note: text },
      },
    },
  },
};

const schemas = Object.fromEntries(Object.entries(FORMS).map(([field, { schema }]) => [`notes.${field}`, schema]));
const cleaned = Object.keys(FORMS).flatMap((field) => [
  `validate.sanitize:notes.${field}`,
  `validate.check:notes.${field}`,
]);
const pipelines = [
  definePipeline({ name: "createNote", steps: [...cleaned, "content.validate:notes", "content.create:notes"] }),
  definePipeline({ name: "getNote", steps: ["content.get:notes"] }),
];

async function bootWith(own: Record<string, Schema>): Promise<Kestrel> {
  const config: KestrelConfigInput = {
    http: { port: 0, host: "127.0.0.1" },
    modules: [
      { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
      {
        use: "@michaelthielemann/kestrel-content-default",
        config: {
          types: {
            notes: { kind: "multi", fields: Object.fromEntries(Object.keys(FORMS).map((field) => [field, "json"])) },
          },
        },
      },
      { use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas: { ...schemas, ...own } } },
    ],
    triggers: [
      { http: "POST /notes", pipeline: "createNote" },
      { http: "GET /notes/:id", pipeline: "getNote" },
    ],
  };
  return boot({ config, modules: await loadModules(root, config), pipelines, root, logger: silentLogger });
}

const BOOT_MS = 120_000;

describe("HTML in a composed schema, sent to a running server", () => {
  let kestrel: Kestrel | undefined;
  let base = "";

  beforeAll(async () => {
    kestrel = await bootWith({});
    base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  }, BOOT_MS);

  afterAll(() => kestrel?.stop());

  for (const [field, { form, sent, stored }] of Object.entries(FORMS)) {
    it(`stores no script and no event attribute at ${form}`, async () => {
      const answer = await fetch(`${base}/notes`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [field]: sent }),
      });
      const created = boundaryCast<{ id: string }>(await answer.json(), "json");
      expect(answer.status, JSON.stringify(created)).toBe(200);
      const read = boundaryCast<Record<string, unknown>>(
        await (await fetch(`${base}/notes/${created.id}`)).json(),
        "json",
      );
      expect(JSON.stringify(read[field])).toBe(JSON.stringify(stored));
    });
  }
});

describe("a union that takes the same text as HTML and as plain text", () => {
  it(
    "is a finding of the boot that names the field and both places, and no other form is",
    async () => {
      const kestrel = await bootWith({});
      await kestrel.stop();
      const found = kestrel.warnings.flatMap((warning) =>
        warning.code === "module-warning" && warning.check === "html-or-plain-text" ? [warning] : [],
      );
      expect(found.map(({ message }) => message)).toEqual([
        'notes.secondText: a text that can match two branches of the union at # is HTML at #/anyOf/1 and plain text at #/anyOf/0, so it is cleaned as HTML, which changes plain text such as "a <b"',
        'notes.markedTag: a text that can match two branches of the union at # is HTML at #/anyOf/0/properties/text and plain text at #/anyOf/1/properties/text, so it is cleaned as HTML, which changes plain text such as "a <b"',
      ]);
      expect(found[0]?.hint).toContain("by a const or an enum under one property, such as type, that they require");
    },
    BOOT_MS,
  );
});

describe("HTML at a place of a schema the server does not clean", () => {
  for (const [place, schema] of Object.entries(REFUSED)) {
    it(`refuses the start for ${place} and names it`, async () => {
      const outcome = await bootWith({ "notes.allOf": schema }).then(
        () => "it starts",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      expect(outcome).toContain("notes.allOf");
      expect(outcome).toContain('format: "html"');
      expect(outcome).toContain(place);
    });
  }
});
