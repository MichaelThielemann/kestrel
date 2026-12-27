import sanitizeHtml from "sanitize-html";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { Result } from "@michaelthielemann/kestrel/result";
import { createValidator, uncleanTexts } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { cleanHtml, sanitize } from "./sanitize.ts";

const LIMIT = 512;
const FRAMES = 1000;
const MIB = 1024 * 1024;
const html = { type: "string", format: "html" };
const nested = (depth: number, element = "b") => `<${element}>`.repeat(depth) + "a" + `</${element}>`.repeat(depth);
const filled = (part: string, bytes = MIB) => part.repeat(Math.floor(bytes / part.length));

async function run(
  step: string,
  payload: Record<string, unknown>,
  schema: Record<string, unknown> = html,
): Promise<Result<Context, KestrelError>> {
  const validator = await createValidator(
    configSchema.parse({ schemas: { "notes.body": schema } }),
    process.cwd(),
    silentLogger,
  );
  const [name = "", ...arg] = step.split(":");
  const factory = boundaryCast<
    Record<string, (arg: string) => (ctx: Context) => Promise<Result<Context, KestrelError>>>
  >(module.steps!(validator), "host")[name]!;
  return factory(arg.join(":"))(createContext({ trigger: { kind: "http", name: "test" }, body: payload, payload }));
}

async function refusal(
  step: string,
  payload: Record<string, unknown>,
  schema?: Record<string, unknown>,
): Promise<KestrelError> {
  const result = await run(step, payload, schema);
  if (result.ok) throw new Error("the text was accepted");
  return result.error;
}

function cpuOf(work: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3; round += 1) {
    const start = process.cpuUsage();
    work();
    const { user, system } = process.cpuUsage(start);
    best = Math.min(best, (user + system) / 1000);
  }
  return best;
}

describe("a text whose elements nest", () => {
  it("is cleaned as before down to the limit", () => {
    expect(cleanHtml(nested(LIMIT))).toEqual({ html: nested(LIMIT), removed: [] });
    expect(cleanHtml(nested(LIMIT, "x"))).toEqual({ html: "a", removed: [{ element: "x", count: LIMIT }] });
    expect(cleanHtml(`${"<b>".repeat(LIMIT)}<b`).cutOff).toBe("b");
  });

  it("is refused below it, also where cleaning would take the elements out", () => {
    for (const text of [
      nested(LIMIT + 1),
      nested(LIMIT + 1, "x"),
      "<b>".repeat(LIMIT + 1),
      nested(LIMIT + 1, "noscript"),
      `<svg>${"<g>".repeat(LIMIT)}`,
      `${"<b>".repeat(LIMIT - 1)}<iframe><i><u>`,
      `${nested(300)}<table>${nested(LIMIT, "div")}`,
    ]) {
      expect(() => sanitize(text), text.slice(0, 60)).toThrow(/512 elements/);
    }
  });

  it("is refused before sanitize-html stops reading, which drops the rest of a text without a word", () => {
    const textAt = (depth: number) => `<p>before</p>${"<b>".repeat(depth)}inside${"</b>".repeat(depth)}<p>after</p>`;
    expect(sanitizeHtml(textAt(1500))).not.toContain("after");
    for (const depth of [LIMIT + 1, 998, 999, 1000, 1001, 1500])
      expect(() => cleanHtml(textAt(depth)), String(depth)).toThrow(/512 elements/);
    expect(cleanHtml(textAt(LIMIT)).html).toBe(textAt(LIMIT));
  });

  it("counts what is open at the same time, and no element a parser closes on its own", () => {
    for (const text of [
      filled("<li>a", 50_000),
      filled("<p>a", 50_000),
      `<table>${filled("<tr><td>a", 50_000)}`,
      filled("<br>", 50_000),
      filled("<b></b>", 50_000),
      `<!-- ${"<b>".repeat(LIMIT * 2)} -->`,
      `<p title="${"<b>".repeat(LIMIT * 2)}">a</p>`,
    ]) {
      expect(() => sanitize(text), text.slice(0, 60)).not.toThrow();
    }
  });

  it("is refused fast, whatever it is made of", () => {
    for (const text of [
      filled("<b>"),
      filled("<x>"),
      filled("<table><tbody><tr><td>"),
      "<b>".repeat(MIB / 8) + filled("</x>", MIB / 2),
      filled("<noscript>"),
      filled("<svg><g>"),
    ]) {
      expect(
        cpuOf(() => expect(() => cleanHtml(text)).toThrow()),
        text.slice(0, 60),
      ).toBeLessThan(200);
    }
  });

  it("costs little at the limit", () => {
    const flat = cpuOf(() => void cleanHtml(filled("<li>a")));
    for (const part of ["</x>", "<b></b>", "</p>", "<x></x>"])
      expect(
        cpuOf(() => void cleanHtml("<div>".repeat(LIMIT - 1) + filled(part, MIB - 5 * LIMIT))),
        part,
      ).toBeLessThan(Math.max(flat, 100) * 5);
  });
});

describe("a write of a text that nests too deep", () => {
  const details = { reason: "markup-too-deep", field: "body", depth: LIMIT + 1, limit: LIMIT };

  it("is refused with field, place, depth, limit, cause and fix, and nothing is cut", async () => {
    const schema = { type: "array", items: { type: "object", properties: { text: html } } };
    const payload = { body: [{ text: "<p>a</p>" }, { text: nested(LIMIT + 1) }] };
    const error = await refusal("sanitize:notes.body", payload, schema);
    expect(error).toEqual({
      code: "VALIDATION",
      status: 400,
      retryable: false,
      message:
        "validate/jsonschema: the HTML at /body/1/text was not stored, because it has more than 512 elements inside each other, and reading it could keep the server busy",
      details: { ...details, path: "/body/1/text" },
      hint: "paste the text without its formatting, or take out elements that only wrap others",
    });
    expect(payload.body[1]?.text).toBe(nested(LIMIT + 1));
    expect((await run("sanitize:notes.body", { body: [{ text: nested(LIMIT) }] }, schema)).ok).toBe(true);
  });

  it("is refused for an entry of the trash with the effect it has there, and without a fix, since no step changes what the trash holds", async () => {
    const body = nested(LIMIT + 1);
    for (const spec of ["sanitizeHtml:body?origin=trash", "sanitize:notes.body?origin=trash"]) {
      expect(await refusal(spec, { body })).toEqual({
        code: "VALIDATION",
        status: 400,
        retryable: false,
        message:
          "validate/jsonschema: the HTML at /body keeps the entry in the trash, because it has more than 512 elements inside each other, and reading it could keep the server busy",
        details: { ...details, path: "/body" },
      });
    }
  });

  it("is refused where a field is one text", async () => {
    expect((await refusal("sanitizeHtml:body", { body: nested(LIMIT + 1) })).details).toEqual({
      ...details,
      path: "/body",
    });
    expect((await refusal("sanitize:notes.body", { body: nested(LIMIT + 1) })).details).toEqual({
      ...details,
      path: "/body",
    });
  });

  it("is refused with a cause and a fix of its own for its iframe elements and the text in them", async () => {
    const body = `<p>a</p><svg><iframe>${"<".repeat(FRAMES)}`;
    const refused = {
      code: "VALIDATION",
      status: 400,
      retryable: false,
      message:
        "validate/jsonschema: the HTML at /body was not stored, because it brings the field over 1000 iframe elements and pieces of text in them, and reading them could keep the server busy",
      details: { reason: "frames-too-complex", field: "body", path: "/body", limit: FRAMES },
      hint: "take out the iframe elements, which cleaning takes out as well",
    };
    for (const step of ["sanitizeHtml:body", "sanitize:notes.body"])
      expect(await refusal(step, { body })).toEqual(refused);
    expect(await refusal("check:notes.body", { body }, { ...html, "x-kestrel-rules": ["noEmptyContent"] })).toEqual(
      refused,
    );
    expect((await run("sanitizeHtml:body", { body: `<p>a</p>${"<iframe>a</iframe>".repeat(400)}` })).ok).toBe(true);
  });

  it("counts the iframe elements of all texts of a field together, and those of the next field anew", async () => {
    const ruled = { ...html, "x-kestrel-rules": ["noEmptyContent"] };
    const texts = Array.from({ length: 5 }, (_, n) => `<p>${n}</p>${"<iframe></iframe>".repeat(FRAMES / 4)}`);
    const refused = {
      message:
        "validate/jsonschema: the HTML at /body/4 was not stored, because it brings the field over 1000 iframe elements and pieces of text in them, and reading them could keep the server busy",
      details: { reason: "frames-too-complex", field: "body", path: "/body/4", limit: FRAMES },
    };
    for (const step of ["sanitize:notes.body", "check:notes.body"]) {
      expect(await refusal(step, { body: texts }, { type: "array", items: ruled }), step).toMatchObject(refused);
      expect((await run(step, { body: texts.slice(1) }, { type: "array", items: ruled })).ok, step).toBe(true);
    }
    const validator = await createValidator(
      configSchema.parse({ schemas: { "notes.body": { type: "array", items: ruled } } }),
      process.cwd(),
      silentLogger,
    );
    for (let round = 0; round < 3; round += 1) {
      expect(validator.check("notes.body", texts.slice(1)).ok).toBe(true);
      expect(() => validator.sanitize("notes.body", texts.slice(1))).not.toThrow();
    }
  });

  it("is refused for formatting that stays open around more blocks than a browser builds it for, over all texts of the field", async () => {
    const wrapped = `<p>${Array.from({ length: 500 }, (_, n) => `<b id="i${n}">`).join("")}${"<p>a</p>".repeat(18)}`;
    const refused = (path: string) => ({
      code: "VALIDATION",
      status: 400,
      retryable: false,
      message: `validate/jsonschema: the HTML at ${path} was not stored, because it brings the formatting open at the starts of the blocks of the field, added up, over 20000 elements, and a browser builds it again for each block, which could stop the page`,
      details: { reason: "formatting-too-complex", field: "body", path, limit: 20_000 },
      hint: "take out the formatting around the paragraphs and set it inside each one",
    });
    const list = { type: "array", items: { type: "object", properties: { text: html } } };
    expect((await run("sanitizeHtml:body", { body: wrapped })).ok).toBe(true);
    expect(await refusal("sanitizeHtml:body", { body: wrapped + "<p>a</p>".repeat(200) })).toEqual(refused("/body"));
    expect(
      await refusal("sanitize:notes.body", { body: ["1", "2", "3"].map((n) => ({ text: wrapped + n })) }, list),
    ).toEqual(refused("/body/2/text"));
    const stored = await run("sanitize:notes.body", { body: [{ text: wrapped }] }, list);
    const [{ text }] = boundaryCast<[{ text: string }]>(stored.ok ? stored.value.payload.body : [], "host");
    expect(await refusal("sanitize:notes.body", { body: [{ text }, { text }, { text }] }, list)).toEqual(
      refused("/body/2/text"),
    );
    expect((await run("sanitize:notes.body", { body: [{ text }, { text }] }, list)).ok).toBe(true);
  });

  it("takes long texts with ordinary formatting, also with an element around all of it", async () => {
    const line = "An ordinary sentence of a pasted document. ".repeat(4);
    const documents = [
      `<p class="MsoNormal"><b><span><i>Title</i></span></b> ${line}<u><a href="https://example.com"><span>link</span></a></u></p>`.repeat(
        4000,
      ),
      `<table>${"<tr><td><p><b><i>a</i></b></p></td><td><p><b><i>b</i></b></p></td></tr>".repeat(8000)}</table>`,
      `<b id="docs-internal-guid-1">${`<p><span>${line}</span></p><ul><li><p>${line}</p></li></ul>`.repeat(1500)}</b>`,
      `<b><i><u>${`<p>${line}</p>`.repeat(4000)}</u></i></b>`,
    ];
    for (const body of documents) expect((await run("sanitizeHtml:body", { body })).ok, body.slice(0, 60)).toBe(true);
  });

  it("counts a text once that several branches of a union judge", async () => {
    const ruled = { ...html, "x-kestrel-rules": ["noEmptyContent"] };
    const schema = {
      anyOf: [1, 2, 3].map((n) => ({
        type: "object",
        required: ["kind"],
        properties: { kind: { const: n }, text: ruled },
      })),
    };
    expect(
      (
        await run(
          "check:notes.body",
          { body: { kind: 3, text: `<p>a</p>${"<iframe></iframe>".repeat(FRAMES)}` } },
          schema,
        )
      ).ok,
    ).toBe(true);
  });

  it("is refused by the check already where a rule reads the text, but not for an entry of the trash", async () => {
    const schema = { type: "object", properties: { text: { ...html, "x-kestrel-rules": ["noEmptyContent"] } } };
    const body = { text: `<x>${nested(LIMIT)}</x>` };
    expect((await refusal("check:notes.body", { body }, schema)).details).toEqual({ ...details, path: "/body/text" });
    expect((await run("check:notes.body?origin=trash", { body }, schema)).ok).toBe(true);
    const validator = await createValidator(
      configSchema.parse({ schemas: { "notes.body": schema } }),
      process.cwd(),
      silentLogger,
    );
    expect(validator.check("notes.body", body)).toEqual({
      ok: false,
      problems: [{ path: "/text", message: "has more than 512 elements inside each other" }],
    });
  });
});

describe("a stored text that nests too deep", () => {
  it("is not given the choices the entry before it had", async () => {
    const schema = {
      type: "object",
      properties: {
        tone: { enum: ["info"], "x-kestrel-choice": true },
        text: { ...html, "x-kestrel-rules": ["noEmptyContent"] },
      },
    };
    const validator = await createValidator(
      configSchema.parse({ schemas: { "notes.body": schema } }),
      process.cwd(),
      silentLogger,
    );
    const judge = validator.restoredInspector("notes.body", "trash");
    expect(judge({ tone: "old", text: "a" })).toMatchObject({ ok: true, unoffered: ["/tone"] });
    expect(judge({ tone: "info", text: `<x>${nested(LIMIT)}</x>` })).toEqual({
      ok: true,
      problems: [],
      unknownProperties: [],
    });
  });

  it("is named among several with many iframe elements from the one on that is over the limit of the entry", () => {
    const frames = "<iframe></iframe>".repeat(FRAMES / 2);
    expect(
      uncleanTexts({ type: "array", items: html }, [`a${frames}`, `b${frames}`, "<i onclick='b'>c</i>", `c${frames}`]),
    ).toEqual([
      { path: [0], removed: ["<iframe>"] },
      { path: [1], removed: ["<iframe>"] },
      { path: [2], removed: ["onclick on <i>"] },
      { path: [3], removed: [], refused: "frames-too-complex" },
    ]);
  });

  it("is named, and the others are still looked at", () => {
    const schema = { type: "array", items: html };
    const texts = ["<script>a</script>", filled("<b>"), filled("<b>"), "<i onclick='b'>c</i>"];
    let found: unknown;
    expect(cpuOf(() => void (found = uncleanTexts(schema, texts)))).toBeLessThan(1000);
    expect(found).toEqual([
      { path: [0], removed: ["<script>"] },
      { path: [1], removed: [], refused: "markup-too-deep" },
      { path: [2], removed: [], refused: "markup-too-deep" },
      { path: [3], removed: ["onclick on <i>"] },
    ]);
  });
});
