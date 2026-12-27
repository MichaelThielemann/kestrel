import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot as bootKestrel, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
import module from "./module.ts";
import { ENTRIES, type EntryRow } from "./store.ts";
import { declaredIndexName, probePlans, type PlannedStatement } from "../../test-fixtures/queryPlan.ts";

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakeBlobstore();
  },
});

const signIn = defineModule({
  name: "test/signin",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({
    as: async (ctx: Context) =>
      ok({ ...ctx, identity: { id: ctx.headers["x-user-id"] ?? "", claims: { roles: ["admin"] } } }),
  }),
  describe: () => ({ as: { summary: "the caller named by the x-user-id header", reads: [], writes: ["identity"] } }),
});

const PAGES = {
  kind: "multi" as const,
  fields: {
    title: { type: "text" as const, required: true, localized: true },
    parent: { type: "ref" as const, to: "pages" },
    related: { type: "ref" as const, to: "pages" },
  },
};

const SAVE: PipelineDefinition[] = [
  definePipeline({
    name: "createPage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.write",
      { atomic: ["references.check:pages", "content.create:pages", "references.index:pages"] },
    ],
  }),
  definePipeline({
    name: "updatePage",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:pages.write",
      { atomic: ["references.check:pages", "content.update:pages", "references.index:pages"] },
    ],
  }),
  definePipeline({
    name: "createUser",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:users.manage",
      "authn.requireRecentAuth:300",
      "authn.createUser",
    ],
  }),
];

const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importUser", save: "createUser", kind: "user" },
];

const TRANSFER: PipelineDefinition[] = [
  definePipeline({ name: "seedUser", steps: ["authn.createUser"] }),
  ...["createUpload", "uploadPart", "stage", "check", "confirm", "job", "report"].map((step) =>
    definePipeline({ name: step, steps: ["test.as", `transfer.${step}`] }),
  ),
  definePipeline({ name: "advance", steps: ["transfer.advance"] }),
];

const DERIVED = deriveTransferPipelines(SAVE, ROUTES, {
  moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole", "authz.require"] }]),
});

async function boot(): Promise<Kestrel> {
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        {
          use: "@michaelthielemann/kestrel-content-default",
          config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: PAGES } },
        },
        { use: "@michaelthielemann/kestrel-references-default", config: { targets: { pages: { content: "pages" } } } },
        { use: "@michaelthielemann/kestrel-authz-roles", config: { roles: { admin: ["pages.*", "users.*"] } } },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "./signIn.ts", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-direct", config: {} },
        { use: "@michaelthielemann/kestrel-transfer-default", config: { routes: ROUTES, stuckAfterSeconds: 60 } },
      ],
      triggers: DERIVED.triggers,
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "@michaelthielemann/kestrel-references-default": referencesModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "@michaelthielemann/kestrel-authn-multi": authnModule,
      "./signIn.ts": signIn,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-direct": eventsDirect,
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...SAVE, ...DERIVED.pipelines, ...TRANSFER],
    logger: silentLogger,
  });
  await kestrel.start();
  return kestrel;
}

const http = { kind: "http" as const, name: "test" };
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const record = (value: unknown): Record<string, unknown> => boundaryCast<Record<string, unknown>>(value, "json");

const A = "0a0a0a0a-0000-4000-8000-00000000000a";
const B = "0b0b0b0b-0000-4000-8000-00000000000b";
const C = "0c0c0c0c-0000-4000-8000-00000000000c";
const CLARA = "0d0d0d0d-0000-4000-8000-00000000000d";

function transferFile(users: unknown[]): Uint8Array {
  const pages = [
    {
      id: A,
      locales: { de: { title: "Start", parent: null, related: B }, en: { title: "Home", parent: null, related: B } },
    },
    { id: B, locales: { de: { title: "Team", parent: A, related: null } } },
    { id: C, locales: { de: { title: "Kontakt", parent: B, related: A } } },
  ];
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: {
      content: {
        pages: {
          kind: "multi",
          locales: ["de", "en"],
          fields: { title: "text", parent: "ref", related: "ref" },
          count: pages.length,
        },
      },
      users: { count: users.length },
    },
  };
  return encode(JSON.stringify({ manifest, content: { pages }, media: [], users }));
}

async function staged(kestrel: Kestrel, user: string, file: Uint8Array): Promise<string> {
  const as = { "x-user-id": user };
  const created = await kestrel.run("createUpload", {
    trigger: http,
    headers: as,
    body: { size: file.length, sha256: createHash("sha256").update(file).digest("hex") },
  });
  const id = String(record(created.result).id);
  expect(
    (
      await kestrel.run("uploadPart", {
        trigger: http,
        headers: as,
        params: { id },
        payload: { part: "0" },
        files: [{ field: "file", filename: "site.json", contentType: "application/json", data: file }],
      })
    ).status,
  ).toBe(200);
  expect((await kestrel.run("stage", { trigger: http, headers: as, params: { id } })).status).toBe(200);
  return id;
}

async function until(kestrel: Kestrel, user: string, id: string, phase: string): Promise<void> {
  for (let round = 0; round < 400; round++) {
    await kestrel.run("advance", { trigger: { kind: "cron", name: "test" } });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const job = await kestrel.run("job", { trigger: http, headers: { "x-user-id": user }, params: { id } });
    if (record(job.result).phase === phase) return;
  }
  throw new Error(`the job never reached ${phase}`);
}

async function run(
  kestrel: Kestrel,
  admin: string,
  file: Uint8Array,
  mode: "migration" | "import",
  {
    beforeConfirm,
    conflictMode = "skip",
  }: { beforeConfirm?: (id: string) => Promise<void>; conflictMode?: "skip" | "stop" } = {},
): Promise<string> {
  const id = await staged(kestrel, admin, file);
  const as = { "x-user-id": admin };
  expect((await kestrel.run("check", { trigger: http, headers: as, params: { id }, body: { mode } })).status).toBe(200);
  await until(kestrel, admin, id, "checked");
  await beforeConfirm?.(id);
  expect(
    (
      await kestrel.run("confirm", {
        trigger: http,
        headers: as,
        params: { id },
        body: { conflictMode, includeBroken: true },
      })
    ).status,
  ).toBe(200);
  await until(kestrel, admin, id, "finished");
  return id;
}

const indexOf = (...fields: string[]): string => declaredIndexName(ENTRIES, fields);
const BY_PASS = indexOf("jobId", "state", "pass", "wave", "n");
const BY_NUMBER = indexOf("jobId", "n");
const BY_AGE = indexOf("jobId", "state", "updatedAt");
const BY_SOURCE = indexOf("jobId", "collection", "sourceId");
const BY_RUN = indexOf("runId");
const BY_OUTCOME = indexOf("jobId", "outcome", "n");

const PLANNING = /"jobId" = \? AND "area" IN \(\?, \?\)$/;

const PER_ENTRY: ReadonlyArray<{ query: string; sql: RegExp; index: string; searches: string }> = [
  {
    query: "loading the entry an event names",
    sql: /^SELECT \* .* WHERE "jobId" = \? AND "n" = \? LIMIT 1$/,
    index: BY_NUMBER,
    searches: "jobId=? AND n=?",
  },
  {
    query: "the next staged entries of the check pass",
    sql: /^SELECT \* .*"jobId" = \? AND "state" = \? ORDER BY "pass" ASC, "wave" ASC, "n" ASC/,
    index: BY_PASS,
    searches: "jobId=? AND state=?",
  },
  {
    query: "the next entries of a wave",
    sql: /"state" = \? AND "pass" = \? AND "wave" = \? ORDER BY "n" ASC/,
    index: BY_PASS,
    searches: "jobId=? AND state=? AND pass=? AND wave=?",
  },
  {
    query: "the next entries of the relink pass",
    sql: /"state" = \? AND "pass" = \? ORDER BY "wave" ASC, "n" ASC/,
    index: BY_PASS,
    searches: "jobId=? AND state=? AND pass=?",
  },
  {
    query: "the next wave",
    sql: /"state" = \? AND "pass" = \? ORDER BY "wave" ASC LIMIT/,
    index: BY_PASS,
    searches: "jobId=? AND state=? AND pass=?",
  },
  {
    query: "the entries of a wave that are not settled",
    sql: /^SELECT COUNT\(\*\) .*"jobId" = \? AND "state" IN \(\?, \?, \?, \?\) AND "pass" = \? AND "wave" = \?$/,
    index: BY_PASS,
    searches: "jobId=? AND state=? AND pass=? AND wave=?",
  },
  {
    query: "the entries whose run was lost",
    sql: /^SELECT \* .*"jobId" = \? AND "updatedAt" < \? AND "state" IN/,
    index: BY_AGE,
    searches: "jobId=? AND state=? AND updatedAt<?",
  },
  {
    query: "the entries of one document",
    sql: /^SELECT \* .*"area" = \? AND "collection" = \? AND "sourceId" = \?$/,
    index: BY_SOURCE,
    searches: "jobId=? AND collection=? AND sourceId=?",
  },
  {
    query: "the entries of one account",
    sql: /^SELECT \* .*"area" = \? AND "collection" IS NULL AND "sourceId" = \?$/,
    index: BY_SOURCE,
    searches: "jobId=? AND collection=? AND sourceId=?",
  },
  {
    query: "the targets of the references of an entry",
    sql: /^SELECT \* .*"collection" = \? AND "sourceId" IN \(\?/,
    index: BY_SOURCE,
    searches: "jobId=? AND collection=? AND sourceId=?",
  },
  {
    query: "the media an entry refers to",
    sql: /^SELECT \* .*"area" = \? AND "collection" IS NULL AND "sourceId" IN \(\?/,
    index: BY_SOURCE,
    searches: "jobId=? AND collection=? AND sourceId=?",
  },
  {
    query: "the failed entries of an import that stops at one",
    sql: /^SELECT COUNT\(\*\) .*"jobId" = \? AND "outcome" = \?$/,
    index: BY_OUTCOME,
    searches: "jobId=? AND outcome=?",
  },
  {
    query: "a page of the report narrowed to an outcome",
    sql: /^SELECT \* .*"jobId" = \? AND "outcome" = \? ORDER BY "n" ASC/,
    index: BY_OUTCOME,
    searches: "jobId=? AND outcome=?",
  },
  {
    query: "the entry a run holds",
    sql: /^SELECT \* .* WHERE "runId" = \? AND "state" = \?/,
    index: BY_RUN,
    searches: "runId=?",
  },
];

describe("transfer/default query plans of an import", () => {
  let statements: PlannedStatement[] = [];

  beforeAll(async () => {
    const probe = probePlans();
    try {
      const kestrel = await boot();
      const seeded = await kestrel.run("seedUser", {
        trigger: { kind: "event", name: "seed" },
        body: { username: "admin", password: "a long enough password", roles: ["admin"] },
      });
      const admin = String(record(seeded.result).id);
      const users = [{ id: CLARA, username: "clara", roles: ["editor"], active: true }];
      await run(kestrel, admin, transferFile(users), "import");
      await run(kestrel, admin, transferFile(users), "migration");
      const stopping = await run(kestrel, admin, transferFile([]), "import", { conflictMode: "stop" });
      expect(
        (
          await kestrel.run("report", {
            trigger: http,
            headers: { "x-user-id": admin },
            params: { id: stopping },
            query: { outcome: "created" },
          })
        ).status,
      ).toBe(200);
      await run(kestrel, admin, transferFile([]), "import", {
        beforeConfirm: async (id) => {
          const refs = [{ field: "body", target: "media", id: C, via: "body" }];
          expect(
            expectOk(
              await kestrel.contracts
                .get(PERSISTENCE)
                .updateMany<EntryRow>(
                  ENTRIES,
                  { jobId: id, area: "content", collection: "pages", sourceId: A },
                  { check: { status: "new", refs } },
                ),
            ),
          ).toBeGreaterThan(0);
        },
      });
      statements = probe.statements(ENTRIES);
      await kestrel.stop();
    } finally {
      probe.stop();
    }
  });

  it.each(PER_ENTRY)("searches an index for $query", ({ sql, index, searches }) => {
    const found = statements.filter((statement) => sql.test(statement.sql));
    expect(found.length).toBeGreaterThan(0);
    for (const statement of found)
      expect(statement.plan).toEqual([
        expect.stringMatching(
          new RegExp(`^SEARCH ${ENTRIES} USING (COVERING )?INDEX ${index} \\(${searches.replaceAll("?", "\\?")}`),
        ),
      ]);
  });

  it("scans no table, sorts no rows and narrows no whole job by hand in any statement on the entries", () => {
    const byHand = (statement: PlannedStatement, line: string): boolean =>
      line.endsWith("(jobId=?)") && /"jobId" = \? AND /.test(statement.sql) && !PLANNING.test(statement.sql);
    const bad = statements.filter((statement) =>
      statement.plan.some((line) => line.startsWith("SCAN") || line.includes("TEMP B-TREE") || byHand(statement, line)),
    );
    expect(bad.map((statement) => [statement.sql, statement.plan])).toEqual([]);
  });
});
