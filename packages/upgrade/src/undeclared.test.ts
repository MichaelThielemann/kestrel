import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { runDataStep } from "./data.ts";
import { undeclaredContentFindings, undeclaredReadProblems } from "./undeclared.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const row = (properties: Record<string, unknown>) => ({ type: "object", properties, additionalProperties: false });
const kindOf = (type: string, props: Record<string, unknown>) =>
  row({ id: { type: "string" }, type: { const: type }, hidden: { type: "boolean" }, props: row(props) });
const body = {
  type: "array",
  items: {
    oneOf: [
      kindOf("hero", { title: { type: "string" }, text: { type: "string", format: "html" } }),
      { ...kindOf("note", {}), properties: { id: { type: "string" }, type: { const: "note" } } },
    ],
  },
};
const EVIL = "<p>a<script>b</script></p>";

let dir: string;
let file: string;
const projectRoots: string[] = [];
beforeEach(() => {
  dir = tempDir("kestrel-upgrade-undeclared-");
  file = join(dir, "kestrel.db");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  for (const root of projectRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

const MODEL = {
  locales: ["de", "en"],
  types: { notes: { fields: { body: { type: "json" as const, localized: true }, data: { type: "json" as const } } } },
};
const config = (schema: unknown, limits: Record<string, number> = {}) => ({
  schemas: { "notes.body": schema },
  ...limits,
});

async function store(documents: Array<Record<string, unknown>>): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection("notes", { body__de: "json", body__en: "json", data: "json" });
  for (const document of documents) await db.createOne("notes", document);
  db.close();
}

describe("data/undeclared-content", () => {
  it("counts the parts by name and names their entries, and is silent without any", async () => {
    await store([
      {
        id: "a",
        body__de: [
          { type: "quote", props: {} },
          { type: "hero", props: { title: "x", kicker: 1 } },
        ],
        body__en: [{ type: "hero", props: { kicker: 1 } }],
      },
      { id: "b", body__de: [{ type: "quote" }], body__en: null },
      { id: "c", body__de: [{ type: "hero", props: { title: "x" } }] },
    ]);
    const [found, ...more] = await undeclaredContentFindings(file, dir, config(body), MODEL);
    expect(more).toEqual([]);
    expect(found).toMatchObject({
      id: "data/undeclared-content:notes.body",
      rule: "data/undeclared-content",
      severity: "info",
      where: { path: "notes.body" },
      docs: upgradingDocs("data-undeclared-content"),
    });
    expect(found?.message).toBe(
      '4 part(s) of 3 stored value(s) of "notes.body" are no longer declared: type "quote" (2), "kicker" of "hero" (2); in a (body__de), b (body__de), a (body__en)',
    );
    expect(found?.suggestion).toMatch(
      /^nothing has to be done: .*declare a name again .*, then run kestrel upgrade data on a new copy, which names the HTML under it that was never cleaned \(data\/unclean-html\)$/,
    );
    expect(await undeclaredContentFindings(file, dir, config({ type: "array" }), MODEL)).toEqual([]);
    expect(await undeclaredContentFindings(file, dir, undefined, MODEL)).toEqual([]);
  });

  it("says on its own how many hidden blocks become visible once their mark is taken out", async () => {
    await store([
      {
        id: "a",
        body__de: [
          { type: "note", hidden: true },
          { type: "note", hidden: true },
          { type: "note", hidden: false },
          { type: "hero", hidden: true },
        ],
      },
    ]);
    const [found] = await undeclaredContentFindings(file, dir, config(body), MODEL);
    expect(found?.message).toContain("3 part(s) of 1 stored value(s)");
    expect(found?.message).toContain('"hidden" of "note" (3)');
    expect(found?.message).toMatch(
      /2 block\(s\) are hidden only by the member "hidden" among them: they become visible to visitors once their entry is saved without it$/,
    );
    expect(found?.suggestion).toMatch(
      /^delete each of these hidden blocks or declare "hidden" for its type before its entry is saved/,
    );
  });

  it("names a value that is too large to be looked into with cause and fix, in a finding of its own", async () => {
    await store([
      { id: "a", body__de: [{ type: "quote" }], body__en: Array.from({ length: 30 }, () => ({ type: "quote" })) },
    ]);
    const findings = await undeclaredContentFindings(file, dir, config(body, { maxNodes: 20 }), MODEL);
    expect(findings.map(({ id }) => id)).toEqual([
      "data/undeclared-content:notes.body",
      "data/undeclared-content:notes.body:unread",
    ]);
    expect(findings[1]?.message).toMatch(
      /^1 stored value\(s\) of "notes.body" are too large to look for parts that are no longer declared, so a read with content\.dropUndeclared:notes does not deliver their entry: a \(body__en: it holds 61 values and maxNodes of validate-jsonschema allows 20\)$/,
    );
    expect(findings.map(({ severity }) => severity)).toEqual(["info", "warning"]);
    expect(findings[1]?.suggestion).toContain("raise maxNodes");
  });

  it("names every entry with isComplete, and the first ten without", async () => {
    await store(
      Array.from({ length: 12 }, (_, i) => ({ id: `n${String(i).padStart(2, "0")}`, body__de: [{ type: "quote" }] })),
    );
    const [short] = await undeclaredContentFindings(file, dir, config(body), MODEL);
    const [whole] = await undeclaredContentFindings(file, dir, config(body), MODEL, true);
    expect(short?.message).toMatch(/n09 \(body__de\), and 2 more, which kestrel upgrade data --all names$/);
    expect(whole?.message).toMatch(/n11 \(body__de\)$/);
  });

  it("names the ten most frequent names, and every one with isComplete", async () => {
    const props = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`m${String(i).padStart(2, "0")}`, i]));
    await store([
      {
        id: "a",
        body__de: [
          { type: "hero", props },
          { type: "hero", props: { m59: 1 } },
        ],
      },
    ]);
    const [short] = await undeclaredContentFindings(file, dir, config(body), MODEL);
    const [whole] = await undeclaredContentFindings(file, dir, config(body), MODEL, true);
    expect(short?.message).toMatch(
      /^61 part\(s\) of 1 .*: "m59" of "hero" \(2\), "m00" of "hero" \(1\), .*"m08" of "hero" \(1\), and 50 more, which kestrel upgrade data --all names; in a \(body__de\)$/,
    );
    expect(whole?.message).toContain('"m58" of "hero" (1); in a');
  });

  it("counts the entries of the trash on their own, by document and language", async () => {
    await store([{ id: "a", body__de: [{ type: "hero" }] }]);
    const db = createPersistenceSqlite({ file });
    await db.ensureCollection("content_trash", {
      type: "string",
      documentId: "string",
      locale: "string",
      fields: "json",
    });
    await db.createOne("content_trash", {
      id: "t1",
      type: "notes",
      documentId: "gone",
      locale: "de",
      fields: { body: [{ type: "quote" }, { type: "note", hidden: true }] },
    });
    await db.createOne("content_trash", {
      id: "t2",
      type: "notes",
      documentId: "big",
      locale: "en",
      fields: { body: Array.from({ length: 30 }, () => ({ type: "quote" })) },
    });
    await db.createOne("content_trash", {
      id: "t3",
      type: "other",
      documentId: "x",
      locale: null,
      fields: { body: [{ type: "quote" }] },
    });
    db.close();
    const findings = await undeclaredContentFindings(file, dir, config(body, { maxNodes: 20 }), MODEL);
    expect(findings.map(({ id, severity }) => [id, severity])).toEqual([
      ["data/undeclared-content:notes.body:trash", "info"],
      ["data/undeclared-content:notes.body:trash:unread", "info"],
    ]);
    expect(findings[0]?.message).toMatch(
      /^2 part\(s\) of 1 stored value\(s\) of "notes\.body" in the trash are no longer declared: type "quote" \(1\), "hidden" of "note" \(1\); in gone \(body in de\)\. 1 block\(s\) are hidden only by/,
    );
    expect(findings[0]?.suggestion).toMatch(
      /^nothing has to be done: an entry that is brought back keeps them; declare a name again/,
    );
    expect(findings[1]?.message).toMatch(
      /^1 stored value\(s\) of "notes\.body" in the trash are too large .*: big \(body in en: it holds 61 values/,
    );
  });

  it("says that a schema which cannot be used was not checked", async () => {
    await store([{ id: "a", body__de: [{ type: "quote" }] }]);
    const [found] = await undeclaredContentFindings(file, dir, config("./missing.json"), MODEL);
    expect(found).toMatchObject({
      id: "data/undeclared-content:notes.body:unchecked",
      severity: "warning",
      message: expect.stringMatching(
        /^the content of "notes.body" was not searched for parts that are no longer declared, because its schema cannot be used: /,
      ) as unknown,
    });
  });

  it("is part of upgrade data, where the HTML of such a part is in no other finding", async () => {
    const root = tempDir(".tmp-undeclared-test-", join(PROJECT_ROOT, "__fixtures__"));
    projectRoots.push(root);
    const modules = [
      {
        use: "@michaelthielemann/kestrel-content-default",
        config: {
          locales: ["de", "en"],
          types: { notes: { kind: "multi", fields: { body: { type: "json", localized: true } } } },
        },
      },
      { use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas: { "notes.body": "body.json" } } },
    ];
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "tmp", type: "module" }));
    await writeFile(join(root, "body.json"), JSON.stringify(body));
    await writeFile(
      join(root, "kestrel.config.ts"),
      `export default { modules: ${JSON.stringify(modules)}, triggers: [] };\n`,
    );
    await store([
      {
        id: "a",
        body__de: [
          { type: "quote", props: { text: EVIL } },
          { type: "hero", props: { text: EVIL } },
        ],
      },
    ]);
    const result = await runDataStep(file, root);
    const messages = (rule: string) =>
      result.report?.findings.filter((one) => one.rule === rule).map(({ message }) => message);
    expect(messages("data/undeclared-content")).toEqual([expect.stringContaining('type "quote" (1); in a (body__de)')]);
    expect(messages("data/unclean-html")).toEqual([
      expect.stringMatching(/^1 stored text\(s\) .*: a \(body__de\/1\/props\/text: <script>\)$/),
    ]);
  });
});

describe("undeclaredReadProblems", () => {
  const modules = (roles?: Record<string, string[]>, anonymous: string[] = []) => [
    {
      use: "@michaelthielemann/kestrel-validate-jsonschema",
      config: { schemas: { "notes.body": body, "members.card": body } },
    },
    ...(roles === undefined ? [] : [{ use: "@michaelthielemann/kestrel-authz-roles", config: { roles, anonymous } }]),
  ];
  const manifest = (steps: Record<string, string[]>, http = Object.keys(steps)) => ({
    pipelines: Object.entries(steps).map(([name, specs]) => ({
      name,
      steps: specs.map((spec) => ({ spec, name: spec.split(":")[0] ?? spec })),
    })),
    triggers: { http: http.map((pipeline) => ({ pipeline })) },
  });
  const named = (
    steps: Record<string, string[]>,
    roles?: Record<string, string[]>,
    anonymous?: string[],
    http?: string[],
  ) => undeclaredReadProblems(modules(roles, anonymous), manifest(steps, http)).map(({ pipeline }) => pipeline);

  it("names a pipeline that gives a visitor what the site no longer declares, with cause and fix", () => {
    const problems = undeclaredReadProblems(
      modules(),
      manifest({
        teaser: ["authz.require:notes.read", "content.list:notes?status=published", "authz.fields:notes?shape=list"],
      }),
    );
    expect(problems).toEqual([
      {
        code: "undeclared-content-delivered",
        severity: "warning",
        owner: "kestrel",
        pipeline: "teaser",
        reason:
          'content.list:notes hands out stored parts of "body" that the site no longer declares, because content.dropUndeclared:notes does not run after it',
        hint: "add content.dropUndeclared:notes after content.list:notes, before site.resolveLinks; for a pipeline somebody edits from, require a permission of the type beyond reading, such as notes.write, with authz.require instead",
      },
    ]);
  });

  it("reads content.get, content.list and site.resolve, and leaves out a type without a schema and a pipeline no request reaches", () => {
    const steps = {
      one: ["content.get:notes"],
      many: ["content.list:notes"],
      page: ["site.resolve:notes?home=home"],
      other: ["content.get:plain"],
      inner: ["content.get:notes"],
      done: ["content.get:notes", "content.dropUndeclared:notes"],
      wrong: ["content.get:notes", "content.dropUndeclared:members"],
    };
    expect(named(steps, undefined, undefined, ["one", "many", "page", "other", "done", "wrong"])).toEqual([
      "one",
      "many",
      "page",
      "wrong",
    ]);
  });

  it("takes a permission beyond reading as the mark of an editor, and neither a sign-in nor the right to read another type", () => {
    const steps = {
      edit: ["authn.requireUser", "authz.require:notes.manage", "content.get:notes"],
      both: ["authz.require:notes.read", "authz.require:notes.write", "content.get:notes"],
      member: ["authn.requireUser", "authz.requireRole", "authz.require:notes.read", "content.get:notes"],
      other: ["authz.require:members.read", "content.get:notes"],
    };
    expect(named(steps)).toEqual(["member", "other"]);
  });

  it("asks the roles whether somebody who only reads the type gets through", () => {
    const steps = {
      all: ["authz.require:notes.read", "content.get:notes"],
      signedIn: ["authn.requireUser", "authz.require:notes.read", "content.get:notes"],
    };
    expect(named(steps, { admin: ["*"], editor: ["notes.*"] })).toEqual([]);
    expect(named(steps, { admin: ["*"], editor: ["notes.*"] }, ["notes.read"])).toEqual(["all"]);
    expect(named(steps, { admin: ["*"], member: ["notes.read"] })).toEqual(["all", "signedIn"]);
    const area = { area: ["authn.requireUser", "authz.require:intranet.view", "content.get:notes"] };
    expect(named(area, { admin: ["*"], member: ["notes.read", "intranet.view"] })).toEqual(["area"]);
    expect(named(area, { admin: ["*"], editor: ["notes.*", "intranet.view"] })).toEqual([]);
    expect(named(area)).toEqual(["area"]);
    expect(
      named({ open: ["content.get:notes"], signedIn: ["authn.requireUser", "content.get:notes"] }, { admin: ["*"] }),
    ).toEqual(["open"]);
  });
});
