import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boot, silentLogger, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import content from "@michaelthielemann/kestrel-content-default";
import { CORRECTIONS_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import revisions from "@michaelthielemann/kestrel-revisions-default";
import validate from "@michaelthielemann/kestrel-validate-jsonschema";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const PASSWORD = "a long enough password";
const html = { type: "string", format: "html" };
const rows = { type: "array", items: { type: "object", properties: { text: html } } };
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const CHECKED = ["intro", "blocks"].flatMap((field) => [
  `validate.check:notes.${field}`,
  `validate.sanitize:notes.${field}`,
  `validate.check:notes.${field}`,
]);
const PIPELINES = [
  definePipeline({ name: "login", steps: ["authn.login"] }),
  definePipeline({
    name: "createUnchecked",
    steps: [...SIGNED, { atomic: ["content.create:notes", "revisions.record:notes"] }],
  }),
  definePipeline({
    name: "updateNote",
    steps: [...SIGNED, ...CHECKED, { atomic: ["content.update:notes", "revisions.record:notes"] }],
  }),
  definePipeline({ name: "listRevisions", steps: [...SIGNED, "revisions.list:notes"] }),
  definePipeline({
    name: "restoreRevision",
    steps: [
      ...SIGNED,
      "revisions.restore:notes",
      ...CHECKED,
      { atomic: ["content.update:notes", "revisions.record:notes"] },
      "revisions.reportRestore",
    ],
  }),
  definePipeline({ name: "getNote", steps: ["content.get:notes"] }),
];

let kestrel: Kestrel;
let token = "";

type Input = { params?: Record<string, string>; payload?: Record<string, unknown> };

async function done(pipeline: string, input: Input = {}): Promise<Record<string, unknown>> {
  const answer = await kestrel.run(pipeline, {
    trigger: { kind: "http", name: "test" },
    headers: { authorization: `Bearer ${token}` },
    ...input,
  });
  expect(answer.status, `${pipeline}: ${answer.error ?? ""}`).toBe(200);
  return boundaryCast<Record<string, unknown>>(answer.result, "json");
}

beforeAll(async () => {
  const modules: Array<[string, ModuleDefinition, Record<string, unknown>]> = [
    ["store", persistence, { file: join(tempDir("kestrel-link-text-"), "site.db") }],
    ["content", content, { types: { notes: { kind: "multi", fields: { intro: "text", blocks: "json" } } } }],
    [
      "validate",
      validate,
      {
        rawHtml: { "notes.intro": "a test stores the text as sent", "notes.blocks": "a test stores the text as sent" },
        schemas: {
          "notes.intro": html,
          "notes.blocks": { type: "array", items: { type: "object", properties: { text: html, rows } } },
        },
      },
    ],
    ["revisions", revisions, {}],
    ["authz", authz, { roles: { admin: ["*"] } }],
    ["authn", authn, { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } }],
  ];
  kestrel = await boot({
    config: { modules: modules.map(([use, , config]) => ({ use, config })), triggers: [], http: null },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: PIPELINES,
    logger: silentLogger,
  });
  await kestrel.start();
  token = String((await done("login", { payload: { username: "owner", password: PASSWORD } })).token);
});

afterAll(() => kestrel.stop());

const linked = (href: string) => `<p><a href="${href}">x</a></p>`;
const note = (href: string) => ({
  intro: linked(href),
  blocks: [{ text: linked(href), rows: [{ text: linked(href) }] }],
});
const PATHS = ["/intro", "/blocks/0/text", "/blocks/0/rows/0/text"];
const corrected = {
  corrections: PATHS.map((path) => ({ path, written: linked("/a"), changes: ["edge-white-space"] })),
  total: 3,
};

describe("the address of a link in the rich text of a saved entry", () => {
  it("is corrected and named in a field, a block and a row of a block", async () => {
    const { id } = await done("createUnchecked", { payload: note("/old") });
    const saved = await done("updateNote", { params: { id: String(id) }, payload: note(" /a ") });
    expect(saved._corrected).toEqual(corrected);
    expect(await done("getNote", { params: { id: String(id) } })).toMatchObject(note("/a"));
  });

  it("is corrected and named when a version that holds it as sent is restored", async () => {
    const id = String((await done("createUnchecked", { payload: note(" /a ") })).id);
    const [first] = boundaryCast<Array<{ id: string }>>(
      (await done("listRevisions", { params: { id } })).items,
      "json",
    );
    const restored = await done("restoreRevision", { params: { id, revisionId: first?.id ?? "" } });
    expect(restored._corrected).toEqual(corrected);
    expect(await done("getNote", { params: { id } })).toMatchObject(note("/a"));
  });

  it(`names the first ${CORRECTIONS_LIMIT} of more texts and counts all`, async () => {
    const { id } = await done("createUnchecked", { payload: note("/old") });
    const many = CORRECTIONS_LIMIT + 10;
    const saved = await done("updateNote", {
      params: { id: String(id) },
      payload: { intro: "", blocks: Array.from({ length: many }, () => ({ text: linked(" /a ") })) },
    });
    const { corrections, total } = boundaryCast<{ corrections: unknown[]; total: number }>(saved._corrected, "json");
    expect([corrections.length, total]).toEqual([CORRECTIONS_LIMIT, many]);
  });
});
