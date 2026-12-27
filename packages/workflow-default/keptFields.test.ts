import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, defineModule, silentLogger, type Kestrel } from "@michaelthielemann/kestrel";
import { COMPLETENESS, type Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { ok } from "@michaelthielemann/kestrel/result";
import "@michaelthielemann/kestrel-contracts/keptFields";
import authz from "@michaelthielemann/kestrel-authz-roles";
import content from "@michaelthielemann/kestrel-content-default";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import workflow from "./module.ts";

const REVIEW = {
  field: "status",
  initial: "draft",
  states: { draft: {}, review: { locked: true }, published: {} },
  transitions: {
    submit: { from: "draft", to: "review", permission: "pages.submit", schedulable: true },
    approve: { from: "review", to: "published", permission: "pages.approve" },
  },
};
const text = { type: "text", localized: true };
const TYPES = {
  pages: {
    kind: "multi",
    fields: {
      title: { ...text, required: true },
      proof: { ...text, required: true },
      status: { type: "enum", options: ["draft", "review", "published"], localized: true },
    },
  },
};

const ROLES = { owner: ["*"], writer: ["pages.*"], editor: ["pages.*"] };
const FIELDS = {
  writer: { pages: ["id", "title", "_corrected"] },
  editor: { pages: ["id", "title", "status", "_corrected"] },
};

const authn = defineModule({
  name: "authn/test",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    requireUser: async (ctx: Context) =>
      ok({ ...ctx, identity: { id: "u", claims: { roles: [ctx.headers["x-role"]] } } }),
    loadCopy: async (ctx: Context) =>
      ok({
        ...ctx,
        ...(ctx.keptFields === undefined ? {} : { keptFields: { ...ctx.keptFields, whole: true as const } }),
        payload: { title: "Titel", status: "draft" },
      }),
  }),
  describe: () => ({
    requireUser: {
      summary: "signs in with the role x-role names",
      reads: [],
      writes: ["identity"],
      security: "required" as const,
    },
    loadCopy: { summary: "puts a whole stored entry into the payload", reads: [], writes: ["payload", "keptFields?"] },
  }),
});

const pipeline = (name: string, step: string, write: string, verb = "write") =>
  definePipeline({
    name,
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      `authz.require:pages.${verb}`,
      "authz.keepFields:pages",
      { atomic: [...(step === "" ? [] : [step]), write] },
      "authz.fields:pages?shape=item",
    ],
  });
const PIPELINES = [
  pipeline("create", "workflow.guard:pages", "content.create:pages"),
  pipeline("update", "workflow.guard:pages", "content.update:pages"),
  pipeline("submit", "", "workflow.apply:pages?transition=submit", "submit"),
  pipeline("approve", "", "workflow.apply:pages?transition=approve", "approve"),
  definePipeline({
    name: "status",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.approve",
      "authz.keepFields:pages",
      "workflow.status:pages",
    ],
  }),
  definePipeline({
    name: "applyCopy",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.write",
      "authz.keepFields:pages",
      "authn.loadCopy",
      { atomic: ["workflow.guard:pages", "content.update:pages"] },
      "authz.fields:pages?shape=item",
    ],
  }),
  ...["schedule", "unschedule"].map((step) =>
    definePipeline({
      name: step,
      steps: [
        "authn.requireUser",
        "authz.requireRole",
        "authz.require:pages.submit",
        "authz.keepFields:pages",
        { atomic: [`workflow.${step}:pages?transition=submit`] },
      ],
    }),
  ),
];

let kestrel: Kestrel | undefined;
afterEach(() => kestrel?.stop());

type Role = keyof typeof ROLES;

const unreadable = defineModule({
  name: "completeness/test",
  provides: [COMPLETENESS],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup(): Promise<Completeness> {
    return {
      targets: () => ["pages.proof"],
      gaps: () => {
        throw new MarkupRefused("markup-too-deep", "/1/text");
      },
      withoutEmptyTexts: (_target, value) => value,
      withoutUndeclared: (_target, value) => ({ value }),
      undeclared: () => ({ places: [], total: 0, unhidden: 0 }),
    };
  },
});

async function booted(
  proof = "Beleg",
  more: Partial<typeof REVIEW> | { states: Record<string, object> } = {},
  completeness?: typeof unreadable,
): Promise<(pipeline: string, role: Role, body?: Record<string, unknown>) => ReturnType<Kestrel["run"]>> {
  const running = await boot({
    config: {
      modules: [
        { use: "store", config: { file: ":memory:" } },
        { use: "content", config: { types: TYPES, locales: ["de", "en"], defaultLocale: "de" } },
        { use: "authn", config: {} },
        { use: "authz", config: { roles: ROLES, fields: FIELDS } },
        ...(completeness === undefined ? [] : [{ use: "completeness", config: {} }]),
        { use: "workflow", config: { collections: { pages: { ...REVIEW, ...more } } } },
      ],
      triggers: [],
      http: null,
    },
    modules: {
      store: persistence,
      content,
      authn,
      authz,
      workflow,
      ...(completeness === undefined ? {} : { completeness }),
    },
    pipelines: PIPELINES,
    logger: silentLogger,
  });
  kestrel = running;
  const run = (name: string, role: Role, body: Record<string, unknown> = {}, params: Record<string, string> = {}) =>
    running.run(name, {
      trigger: { kind: "http", name: "test" },
      headers: { "x-role": role },
      params,
      body,
      payload: body,
    });
  const { id } = boundaryCast<{ id: string }>((await run("create", "owner", { title: "Titel", proof })).result, "json");
  return (name, role, body) => run(name, role, body, { id });
}

const said = (answer: { error?: string; details?: unknown }) =>
  `${answer.error ?? ""} ${JSON.stringify(answer.details ?? {})}`;

describe("workflow/default for a caller that sees an entry in part", () => {
  it("leaves the state alone where it is not sent, and refuses it where it is, before the state is told", async () => {
    const run = await booted();
    expect((await run("update", "writer", { title: "Neu" })).status).toBe(200);
    const sent = await run("update", "writer", { title: "Neu", status: "published" });
    expect(sent.details).toEqual({
      reason: "kept-field",
      fields: [{ field: "status", message: "must not be changed by this account" }],
    });
    expect(said(sent)).not.toContain("draft");
    expect((await run("update", "editor", { status: "published" })).details).toEqual({
      reason: "transition-required",
      state: "draft",
    });
  });

  it("names no state it does not see in a refusal, and runs no transition of it", async () => {
    const run = await booted();
    const refused = await run("submit", "writer");
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-field" } });
    expect(said(refused)).not.toMatch(/status|draft/);
    expect((await run("submit", "editor")).status).toBe(200);
    const locked = await run("update", "writer", { title: "Neu" });
    expect(locked).toMatchObject({ status: 409, details: { reason: "locked" } });
    expect(said(locked)).not.toContain("review");
    expect((await run("update", "editor", { title: "Neu" })).details).toEqual({ reason: "locked", state: "review" });
  });

  it("plans no transition of a state it does not see, and takes back no plan of one, whether or not there is one", async () => {
    const run = await booted();
    const at = Date.now() + 60_000;
    const refused = [await run("schedule", "writer", { at }), await run("unschedule", "writer")];
    expect((await run("schedule", "editor", { at })).status).toBe(200);
    refused.push(await run("unschedule", "writer"));
    expect((await run("submit", "owner")).status).toBe(200);
    refused.push(await run("schedule", "writer", { at }));
    for (const answer of refused) {
      expect(answer).toMatchObject({ status: 400, details: { reason: "kept-field" } });
      expect(said(answer)).not.toMatch(/status|draft|review/);
    }
    expect((await run("unschedule", "editor")).result).toEqual({ removed: true });
  });

  it("names no state where a working copy or a stored entry holds another one than the document", async () => {
    const run = await booted("Beleg", { states: { draft: {}, review: {}, published: {} } });
    expect((await run("submit", "owner")).status).toBe(200);
    const refused = await run("applyCopy", "writer");
    expect(refused).toMatchObject({ status: 409, details: { reason: "transition-required" } });
    expect(said(refused)).not.toMatch(/"status"|draft|"review"/);
    expect(refused.error).toContain("a transition");
    expect((await run("applyCopy", "editor")).error).toContain('"status" is "review"');
  });

  it("names no field it does not see where an empty one keeps the entry offline", async () => {
    const run = await booted("");
    expect((await run("submit", "editor")).status).toBe(200);
    const refused = await run("approve", "editor");
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-required" } });
    expect(said(refused)).not.toContain("proof");
    expect((await run("approve", "owner")).details).toMatchObject({
      reason: "blocked",
      details: { gaps: [{ paths: ["/proof"] }] },
    });
  });

  it("names no field it does not see whose text the rule of its places cannot read", async () => {
    const run = await booted("Beleg", {}, unreadable);
    expect((await run("submit", "editor")).status).toBe(200);
    const refused = await run("approve", "editor");
    expect(refused).toMatchObject({ status: 400, details: { reason: "kept-invalid" } });
    expect(said(refused)).not.toContain("proof");
    expect((await run("approve", "owner")).details).toMatchObject({
      reason: "blocked",
      code: "markup-too-deep",
      details: { path: "/proof/1/text" },
    });
    const status = async (role: Role) => (await run("status", role)).result;
    expect(await status("owner")).toMatchObject({
      options: [{ transition: "approve", blocked: { code: "markup-too-deep", details: { path: "/proof/1/text" } } }],
    });
    expect(await status("editor")).toMatchObject({
      options: [{ transition: "approve", blocked: { code: "invalid" } }],
    });
    expect(JSON.stringify(await status("editor"))).not.toContain("proof");
  });
});
