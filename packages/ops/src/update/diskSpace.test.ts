import { copyFileSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { ModuleStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { OpsError } from "../errors.ts";
import { LOCATION } from "../harness.fixture.ts";
import { jsonBytes } from "../layout.ts";
import { deploy } from "./deploy.ts";
import { copiesAfterTheGate, diskHint } from "./diskSpace.ts";
import { watchDisk } from "./diskUse.fixture.ts";
import { createUpdateHarness, useVirtualTime, type UpdateHarness } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import type * as Storages from "./storages.ts";
import {
  UPDATE_EXIT,
  type DatabaseCheck,
  type UpdateContext,
  type UpdatePlan,
  type UpdateReceipt,
  type VerifyResult,
} from "./types.ts";

const PERSISTENCE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "persistence-sqlite");
const PASSED: VerifyResult = {
  verdict: "passed",
  checks: [],
  ready: { outcome: "ready", status: 200 },
  ownGeneration: null,
};
const FAILED: VerifyResult = {
  verdict: "failed",
  checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }],
  ready: { outcome: "not-ready", status: 503 },
  ownGeneration: null,
};

const storages = vi.hoisted(() => ({ list: [] as ModuleStorage[] }));
vi.mock("./storages.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Storages>()),
  releaseStorages: async () => storages.list,
}));

useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  storages.list = [];
  for (const h of harnesses.splice(0)) await h.dispose();
});

const rewrite = (word: string): string => `UPDATE ballast SET "text" = "text" || '${word}'`;

const CONVERTS: ModuleStorage = {
  module: "ballast/default",
  version: "7.0.0",
  convertsFrom: "6.0.0",
  migrations: [
    {
      id: "ballast-default:texts",
      introducedIn: "7.0.0",
      kind: "auto",
      blobWrites: false,
      summary: "writes every text again",
      detect: async ({ db }) => {
        await db.ensureCollection("ballast", { text: "string" });
        const stored = await db.count("ballast", { text: "stored" });
        return isErr(stored) ? stored : ok({ pending: stored.value === 0 ? 1 : 0, sample: [] });
      },
      plan: async () => ok({ counts: {}, notes: [] }),
      apply: async ({ db }) => {
        await db.updateMany("ballast", {}, { text: "x".repeat(1010) });
        await db.updateOne("ballast", "1", { text: "stored" });
        return ok({ counts: {}, notes: [] });
      },
    },
  ],
};

const MIGRATES = `import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const db = new DatabaseSync(process.env.DB);
db.exec(${JSON.stringify(`PRAGMA journal_mode = WAL; ${rewrite("migrated")}; INSERT INTO content_migrations VALUES ('all-texts', 0, 1, 0)`)});
writeFileSync(process.env.KESTREL_BOOT_REPORT, JSON.stringify({ schema: 1, localStart: true, warnings: [] }));
const server = createServer((req, res) => {
  res.statusCode = req.url === "/ready" ? 200 : 404;
  res.end();
}).listen(Number(process.env.PORT), "127.0.0.1");
process.once("SIGTERM", () => { db.close(); server.close(() => process.exit(0)); });
`;

const converting: DatabaseCheck = async (database) => {
  const dir = join(dirname(database), "database-check");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "db.sqlite");
  copyFileSync(database, file);
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; ${rewrite("converted")}`);
  db.close();
  return {
    problems: [],
    refusal: null,
    started: {
      file,
      named: [{ module: "ballast/default", instanceState: ["render_status"], settled: ["ballast"] }],
      bootMs: 1,
    },
  };
};

interface Room {
  h: UpdateHarness;
  ctx: UpdateContext;
  plan: UpdatePlan;
}

async function heavy(options: {
  verdict: VerifyResult;
  modules?: ModuleStorage[];
  content?: string[];
  checkDatabase?: DatabaseCheck;
}): Promise<Room> {
  const { verdict, modules = [], content = [], checkDatabase = converting } = options;
  storages.list = modules;
  const localBoot = {
    command: ["node", "server.mjs"],
    dir: ".",
    env: { DB: "{database}", PORT: "{port}" },
    readyPath: "/ready",
    timeoutSeconds: 30,
  };
  const h = createUpdateHarness({
    from: { renders: false },
    to: { renders: false },
    update: { syncWindowSeconds: 30, localBoot },
  });
  harnesses.push(h);
  writeFileSync(join(h.releaseDir, "server.mjs"), MIGRATES);
  mkdirSync(join(h.releaseDir, "node_modules", "@michaelthielemann"), { recursive: true });
  symlinkSync(
    PERSISTENCE,
    join(h.releaseDir, "node_modules", "@michaelthielemann", "kestrel-persistence-sqlite"),
    "dir",
  );
  await h.target.start();
  await h.target.app?.seed();
  for (const sql of [
    `CREATE TABLE ballast ("id" TEXT PRIMARY KEY, "text" TEXT)`,
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000) INSERT INTO ballast SELECT i, hex(randomblob(500)) FROM n`,
    `CREATE TABLE IF NOT EXISTS content_migrations ("id" TEXT PRIMARY KEY, "appliedAt" INTEGER, "documents" INTEGER, "durationMs" INTEGER)`,
  ])
    h.target.app?.run(sql);
  await h.target.app?.sync();
  const ctx = await h.context({
    host: { contentMigrations: content },
    steps: {
      verify: async () => verdict,
      retire: async () => ({ droplets: [], revisions: [], savedDroplet: null, kept: [], leftovers: [] }),
    },
    checkDatabase,
  });
  const storage = modules.map(({ module, migrations }) => ({
    module,
    id: migrations[0]?.id ?? "",
    kind: "auto" as const,
    blobWrites: false,
    pending: 1,
    introducedIn: "7.0.0",
    stored: null,
  }));
  const plan: UpdatePlan = {
    versions: { from: null, to: versionSet(ctx.release.versions) },
    storage,
    content,
    questions: [],
  };
  const hash = planHash(plan);
  const receipt: UpdateReceipt = {
    schema: "kestrel-ops/update-receipt@1",
    env: "prod",
    runId: "prep01",
    createdAt: 1,
    tool: ctx.tool,
    versions: plan.versions,
    planHash: hash,
    plan,
    rehearsal: {
      ok: true,
      checks: [{ name: "database-check", ok: true, detail: "no problem found", accepted: [] }],
      timings: {},
      peakRssBytes: null,
      fullMedia: false,
    },
  };
  await ctx.backups.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
  return { h, ctx, plan };
}

describe("the room a deploy needs for the copies of the database", () => {
  it.each([
    ["passes", PASSED, UPDATE_EXIT.done, [], []],
    ["fails its verification and goes back", FAILED, UPDATE_EXIT.rolledBack, [], []],
    ["has content migrations", FAILED, UPDATE_EXIT.rolledBack, [], ["all-texts"]],
    ["has storage migrations", FAILED, UPDATE_EXIT.rolledBack, [CONVERTS], []],
    ["has both", FAILED, UPDATE_EXIT.rolledBack, [CONVERTS], ["all-texts"]],
  ])(
    "is no more than the gate asks for when the release writes every row again and the run %s",
    async (_name, verdict, exitCode, modules, content) => {
      const { h, ctx, plan } = await heavy({ verdict, modules, content });
      const scratch = join(h.root, "tmp");
      mkdirSync(scratch);
      vi.stubEnv("TMPDIR", scratch);
      const watch = await watchDisk([join(h.root, "state"), scratch]);
      let size = 0;
      const record = ctx.journal.record.bind(ctx.journal);
      ctx.journal.record = async (...args) => {
        if (args[0] === "gate" && args[1] === "done") {
          size = statSync(ctx.workspace.path("plan.db")).size;
          watch.peak();
        }
        await record(...args);
      };
      const outcome = await deploy(ctx);
      const beside = watch.peak() / size - 1;
      await watch.stop();
      expect(outcome, outcome.message).toMatchObject({ exitCode });
      expect(beside).toBeGreaterThan(1.5);
      expect(beside).toBeLessThan(copiesAfterTheGate(plan) - 0.9);
    },
    60_000,
  );

  it("shrinks to the database of the cutover backup before a deploy that failed goes back", async () => {
    const { ctx } = await heavy({
      verdict: PASSED,
      modules: [CONVERTS],
      checkDatabase: async (database) => {
        await converting(database);
        throw new OpsError("no space left", 1, "database-check");
      },
    });
    const large = (): string[] =>
      readdirSync(ctx.workspace.dir, { recursive: true, encoding: "utf8" }).filter(
        (name) => statSync(join(ctx.workspace.dir, name)).size > 1_000_000,
      );
    const at: Record<string, string[]> = {};
    const record = ctx.journal.record.bind(ctx.journal);
    ctx.journal.record = async (...args) => {
      at[`${args[0]} ${args[1]}`] = large();
      await record(...args);
    };
    expect(await deploy(ctx)).toMatchObject({ exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" });
    const { cutoverBackup } = await readUpdateRun(ctx, ctx.run.id);
    expect(at["database-check failed"]).toHaveLength(3);
    expect(at["rollback started"]).toEqual([`${cutoverBackup ?? ""}.db`]);
    expect(at["re-promote done"]).toEqual([]);
  }, 60_000);

  it("names what helps on the machine that runs the update", () => {
    expect(diskHint("linux")).toBe(
      "free space on this machine, or let XDG_STATE_HOME name a directory on a larger disk",
    );
    expect(diskHint("darwin")).toBe(
      "free space on the disk that holds the directory; on macOS it is always below ~/Library/Application Support/kestrel",
    );
  });
});
