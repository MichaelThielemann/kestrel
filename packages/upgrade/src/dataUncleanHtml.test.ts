import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { runUpgradeCli } from "./plugin.ts";
import { uncleanHtmlFindings } from "./dataUncleanHtml.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const EVIL = '<p onclick="alert(1)">ok<script>alert(2)</script></p>';
const html = { type: "string", format: "html" };
const body = { type: "array", items: { allOf: [{ properties: { text: html, note: { type: "string" } } }] } };

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-unclean-html-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function projectRoot(schemas: Record<string, unknown>, rawHtml?: Record<string, string>): Promise<string> {
  const root = tempDir(".tmp-unclean-html-test-", join(PROJECT_ROOT, "__fixtures__"));
  projectRoots.push(root);
  const modules = [
    {
      use: "@michaelthielemann/kestrel-content-default",
      config: {
        locales: ["de", "en"],
        types: {
          notes: {
            kind: "multi",
            fields: { body: { type: "json", localized: true }, teaser: "text", intro: "richtext" },
          },
        },
      },
    },
    { use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas, rawHtml } },
  ];
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
  await writeFile(join(root, "body.json"), JSON.stringify(body));
  await writeFile(
    join(root, "kestrel.config.ts"),
    `export default { modules: ${JSON.stringify(modules)}, triggers: [] };\n`,
  );
  return root;
}

describe("data/unclean-html", () => {
  it("lists entry, language, place and what cleaning takes out, and leaves clean and unmarked text out", async () => {
    const root = await projectRoot({ "notes.body": "body.json", "notes.teaser": html });
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body__de: "json", body__en: "json", teaser: "string", intro: "string" });
    await db.createOne("notes", {
      id: "a",
      intro: "<p>clean</p>",
      body__de: [{ text: "<p>clean</p>", note: EVIL }],
      body__en: [{ text: "ok" }, { text: EVIL }],
      teaser: "a<br>b",
    });
    await db.createOne("notes", {
      id: "b",
      body__de: null,
      body__en: null,
      teaser: '<a href="javascript:alert(1)">x</a>',
    });
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter(({ rule }) => rule === "data/unclean-html") ?? [];
    expect(found.map(({ severity, where, docs }) => [severity, where.path, docs])).toEqual([
      ["warning", "notes.body", upgradingDocs("data-unclean-html")],
      ["warning", "notes.teaser", upgradingDocs("data-unclean-html")],
    ]);
    expect(found[0]?.message).toBe(
      '1 stored text(s) of "notes.body" lose markup when they are cleaned, and are read uncleaned until then: a (body__en/1/text: onclick on <p>, <script>)',
    );
    expect(found[1]?.message).toContain("b (teaser: href on <a>)");
    expect(result.exitCode).toBe(0);
  });

  it("names ten and how to see the rest, or every one with all, and says when a schema cannot be used", async () => {
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body: "json" });
    for (let i = 0; i < 12; i++)
      await db.createOne("notes", { id: `n${String(i).padStart(2, "0")}`, body: [{ text: EVIL }] });
    db.close();
    const schemas = { "notes.body": body, "ghosts.body": body };
    const [found] = uncleanHtmlFindings(file, dir, { schemas }, undefined);
    expect(found?.message).toMatch(
      /^12 stored text\(s\) .*n09 \(body\/0\/text: [^)]*\), and 2 more, which --all names$/,
    );
    const [whole] = uncleanHtmlFindings(file, dir, { schemas }, undefined, true);
    expect(whole?.message).toMatch(/^12 stored text\(s\) .*n11 \(body\/0\/text: [^)]*\)$/);
    const [unread] = uncleanHtmlFindings(file, dir, { schemas: { "notes.body": "gone.json" } }, undefined);
    expect(unread).toMatchObject({ id: "data/unclean-html:notes.body:unread", severity: "warning" });
    expect(unread?.message).toContain('the stored HTML of "notes.body" was not checked');
    expect(uncleanHtmlFindings(file, dir, undefined, undefined)).toEqual([]);
  });

  it("finds a script in an entry that no longer fits its schema, and in a branch it would fit were the rest of it right", async () => {
    const html = { type: "string", format: "html" };
    const card = (kind: string, text: unknown) => ({
      type: "object",
      required: ["kind", "title"],
      properties: { kind: { const: kind }, title: { type: "string" }, text },
    });
    const hero = { type: "object", properties: { kind: { enum: ["hero"] }, size: { enum: ["s"] }, text: html } };
    const root = await projectRoot({
      "notes.body": { type: "array", items: { oneOf: [hero, card("rich", html), card("plain", { type: "string" })] } },
    });
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body__de: "json", body__en: "json", teaser: "string" });
    await db.createOne("notes", {
      id: "narrowed",
      body__de: [{ kind: "hero", size: "l", text: EVIL }],
      body__en: null,
    });
    await db.createOne("notes", { id: "split", body__de: [{ kind: "plain", text: EVIL }], body__en: null });
    await db.createOne("notes", { id: "valid", body__de: [{ kind: "plain", title: "T", text: EVIL }], body__en: null });
    db.close();
    const message = (await runDataStep(file, root)).report?.findings.find(
      ({ rule }) => rule === "data/unclean-html",
    )?.message;
    expect(message).toContain("narrowed (body__de/0/text: onclick on <p>, <script>)");
    expect(message).toContain("split (body__de/0/text: ");
    expect(message).not.toContain("valid (");
  });

  it("lists a richtext field without a mark in a schema too, and leaves out a field the config states raw", async () => {
    const root = await projectRoot(
      { "notes.body": "body.json", "notes.intro": { type: "string", maxLength: 500 } },
      { "notes.body": "an import from our own editor" },
    );
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body__de: "json", body__en: "json", teaser: "string", intro: "string" });
    await db.createOne("notes", { id: "a", body__de: [{ text: EVIL }], body__en: null, teaser: EVIL, intro: EVIL });
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter(({ rule }) => rule === "data/unclean-html") ?? [];
    expect(found.map(({ id, where }) => [id, where.path])).toEqual([["data/unclean-html:notes.intro", "notes.intro"]]);
    expect(found[0]?.message).toContain("a (intro: onclick on <p>, <script>)");
    expect(found[0]?.suggestion).toContain(
      "a pipeline that runs validate.sanitizeHtml:intro, which stores the cleaned text",
    );
    const composed = await projectRoot({
      "notes.intro": { anyOf: [{ type: "object", properties: { text: html } }, { type: "string" }] },
    });
    const again =
      (await runDataStep(file, composed)).report?.findings.filter(({ rule }) => rule === "data/unclean-html") ?? [];
    expect(again.map(({ message }) => message)).toEqual([
      expect.stringContaining("a (intro: onclick on <p>, <script>)"),
    ]);
  });

  it("counts the texts over a limit under a rule of their own, each with its reason, also in a field the config states raw", async () => {
    const deep = "<b>".repeat(513);
    const root = await projectRoot(
      { "notes.body": "body.json", "notes.teaser": html },
      { "notes.teaser": "an import from our own editor" },
    );
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body__de: "json", body__en: "json", teaser: "string", intro: "string" });
    await db.createOne("notes", {
      id: "a",
      body__de: [{ text: EVIL }, { text: deep }],
      body__en: null,
      teaser: deep,
      intro: `<x>${"<i>".repeat(512)}`,
    });
    await db.createOne("notes", {
      id: "b",
      body__de: [{ text: "<b>".repeat(512) }],
      body__en: [{ text: deep }],
      teaser: EVIL,
      intro: "a",
    });
    const wrapped = `<p>${Array.from({ length: 500 }, (_, n) => `<b id="i${n}">`).join("")}${"<p>a</p>".repeat(300)}`;
    await db.createOne("notes", { id: "c", body__de: [{ text: wrapped }], body__en: null, teaser: "", intro: "a" });
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter(({ rule }) => rule === "data/deep-html") ?? [];
    expect(found.map(({ id, severity, where, docs }) => [id, severity, where.path, docs])).toEqual([
      ["data/deep-html:notes.body", "warning", "notes.body", upgradingDocs("data-deep-html")],
      ["data/deep-html:notes.teaser", "warning", "notes.teaser", upgradingDocs("data-deep-html")],
      ["data/deep-html:notes.intro", "warning", "notes.intro", upgradingDocs("data-deep-html")],
    ]);
    expect(found[0]?.message).toBe(
      '3 stored text(s) of "notes.body" are over a limit on HTML: a site that reads its texts to the same limits shows the page without them, and a write of the field is refused with the reason named here: a (body__de/1/text: markup-too-deep), c (body__de/0/text: formatting-too-complex), b (body__en/0/text: markup-too-deep)',
    );
    expect(found[0]?.suggestion).toBe(
      "change each text before its entry is saved: for formatting-too-complex take out the formatting around the paragraphs and set it inside each one; for markup-too-deep paste the text without its formatting, or take out elements that only wrap others",
    );
    expect(found[1]?.message).toBe(
      '1 stored text(s) of "notes.teaser" are over a limit on HTML: a site that reads its texts to the same limits shows the page without them, and a write still stores them, since the config names the field in rawHtml: a (teaser: markup-too-deep)',
    );
    expect(found[1]?.suggestion).toMatch(/^change each text where it comes from: for markup-too-deep paste/);
    expect(found[2]?.message).toContain("a (intro: markup-too-deep)");
    expect(
      result.report?.findings.filter(({ rule }) => rule === "data/unclean-html").map(({ message }) => message),
    ).toEqual([
      expect.stringMatching(
        /^1 stored text\(s\) of "notes.body" lose markup .*: a \(body__de\/0\/text: onclick on <p>, <script>\)$/,
      ),
    ]);
    const many = createPersistenceSqlite({ file: join(dir, "many.db") });
    await many.ensureCollection("notes", { body: "json" });
    await many.createOne("notes", { id: "a", body: Array.from({ length: 12 }, () => ({ text: deep })) });
    many.close();
    const [first, ...others] = uncleanHtmlFindings(
      join(dir, "many.db"),
      dir,
      { schemas: { "notes.body": body } },
      undefined,
    );
    expect(others).toEqual([]);
    expect(first?.message).toMatch(
      /^12 stored text\(s\) .*, a \(body\/9\/text: markup-too-deep\), and 2 more, which --all names$/,
    );
  });

  it("counts the texts of entries in the trash on their own", async () => {
    const deep = "<b>".repeat(513);
    const root = await projectRoot(
      { "notes.body": "body.json", "notes.teaser": html },
      { "notes.teaser": "an import from our own editor" },
    );
    const db = createPersistenceSqlite({ file });
    const types = {
      notes: { kind: "multi", fields: { body: { type: "json", localized: true }, teaser: "text", intro: "richtext" } },
      other: { kind: "multi", fields: { intro: "richtext" } },
    } as const;
    const { trash, ...content } = await createContentDefault(
      { locales: ["de", "en"], defaultLocale: "de", types },
      db,
      Date.now,
      { trashRetentionDays: 30 },
    );
    const by = { id: null, name: null };
    const store = async (type: string, data: Record<string, unknown>): Promise<string> => {
      const created = await content.create(type, data, { locale: "de" });
      if (!created.ok) throw new Error(created.error.message);
      return created.value.id;
    };
    const note = { body: [{ text: EVIL }, { text: deep }], teaser: deep, intro: "a" };
    const [gone, live, other] = [
      await store("notes", note),
      await store("notes", note),
      await store("other", { intro: deep }),
    ];
    expect((await content.update("notes", gone, { body: [{ text: deep }] }, { locale: "en" })).ok).toBe(true);
    for (const [type, id] of [
      ["notes", gone],
      ["other", other],
    ] as const) {
      expect((await trash?.trash(type, id, by))?.ok).toBe(true);
      expect((await content.remove(type, id)).ok).toBe(true);
    }
    db.close();
    const result = await runDataStep(file, root);
    const found = result.report?.findings.filter(({ rule }) => rule === "data/deep-html") ?? [];
    expect(found.map(({ id, where, message }) => [id, where.path, message])).toEqual([
      [
        "data/deep-html:notes.body",
        "notes.body",
        `1 stored text(s) of "notes.body" are over a limit on HTML: a site that reads its texts to the same limits shows the page without them, and a write of the field is refused with the reason named here: ${live} (body__de/1/text: markup-too-deep)`,
      ],
      [
        "data/deep-html:notes.body:trash",
        "notes.body",
        `2 text(s) of "notes.body" in the trash are over a limit on HTML, so their entries cannot be brought back: ${gone} (body__de/1/text: markup-too-deep), ${gone} (body__en/0/text: markup-too-deep)`,
      ],
      ["data/deep-html:notes.teaser", "notes.teaser", expect.stringContaining(`${live} (teaser: markup-too-deep)`)],
    ]);
    expect(found[1]?.suggestion).toBe(
      "nothing to do, unless one of these entries is needed again: each goes for good when its time in the trash ends",
    );
    expect(
      result.report?.findings.filter(({ rule }) => rule === "data/unclean-html").map(({ message }) => message),
    ).toEqual([expect.stringMatching(/^1 stored text\(s\) of "notes.body" .*\(body__de\/0\/text: /)]);
  });

  it("prints stored names without a character a terminal acts on, and cuts them", async () => {
    const attributes = Array.from({ length: 3000 }, (_, index) => `x\u001b[2J${index}="1"`).join(" ");
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body: "json" });
    await db.createOne("notes", {
      id: `n\u001b]0;x\u0007${"y".repeat(500)}`,
      body: { [`k\u001b[31m\n${"z".repeat(500)}`]: `<p ${attributes}>a</p>` },
    });
    db.close();
    const [found] = uncleanHtmlFindings(
      file,
      dir,
      { schemas: { "notes.body": { additionalProperties: html } } },
      undefined,
      true,
    );
    expect(found?.message).not.toMatch(/\p{Cc}/u);
    expect(found?.message).toContain("n\\u001b]0;x\\u0007yyy");
    expect(found?.message).toContain("body/k\\u001b[31m\\u000azzz");
    expect(found?.message).toContain("x\\u001b[2j0 on <p>");
    expect(found?.message).toMatch(/, and 2995 more parts\)$/);
    expect(found?.message.length).toBeLessThan(900);
  });

  it("reads --all from the command", async () => {
    const root = await projectRoot({ "notes.teaser": html });
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("notes", { body__de: "json", body__en: "json", teaser: "string" });
    for (let i = 0; i < 12; i++) await db.createOne("notes", { id: `n${String(i).padStart(2, "0")}`, teaser: EVIL });
    db.close();
    const printed = async (...flags: string[]): Promise<string> => {
      const lines: string[] = [];
      expect(
        await runUpgradeCli(["data", "--db", file, "--root", root, ...flags], {
          stdout: (line) => void lines.push(line),
          stderr: (line) => void lines.push(line),
        }),
      ).toBe(0);
      return lines.join("\n");
    };
    expect(await printed()).toContain("and 2 more, which --all names");
    expect(await printed("--all")).toContain("n11 (teaser: ");
  });
});
