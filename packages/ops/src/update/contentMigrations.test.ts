import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { LocalBootConfig } from "../environments.ts";
import { notesOf, OpsError } from "../errors.ts";
import { ledgerIds, runContentMigrations } from "./contentMigrations.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const harnesses: UpdateHarness[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const STAND_IN = `import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
writeFileSync(process.env.OUT, JSON.stringify(process.env));
const db = new DatabaseSync(process.env.DB);
if (!db.prepare("SELECT 1 AS hit FROM content_migrations WHERE id = 'count-hits'").get()) {
  db.exec("UPDATE counters SET n = n + 1 WHERE id = 'hits'");
  if (process.env.CRASH_MARK && !existsSync(process.env.CRASH_MARK)) {
    writeFileSync(process.env.CRASH_MARK, "crashed");
    process.kill(process.pid, "SIGKILL");
  }
  if (process.env.SKIP !== "yes") db.exec("INSERT INTO content_migrations VALUES ('count-hits', 0, 1, 0)");
  if (process.env.EXTRA === "yes") db.exec("INSERT INTO content_migrations VALUES ('unplanned', 0, 0, 0)");
}
db.close();
writeFileSync(process.env.KESTREL_BOOT_REPORT, JSON.stringify({ schema: 1, localStart: true, warnings: [], undelivered: process.env.RAISED?.split(" ") }));
createServer((req, res) => {
  res.statusCode = req.url === "/ready" ? 200 : 404;
  res.end();
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

const PORT_TAKEN = `import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { boot, consoleLogger } from ${JSON.stringify(new URL("../../../core/src/index.ts", import.meta.url).href)};
setTimeout(() => process.exit(9), 60_000).unref();
const port = Number(process.env.PORT);
appendFileSync(process.env.STARTS, port + "\\n");
if (readFileSync(process.env.STARTS, "utf8").trim().split("\\n").length <= Number(process.env.TAKEN)) {
  const other = createServer((_req, res) => {
    res.statusCode = 503;
    res.end();
  });
  await new Promise((done) => other.listen(port, "127.0.0.1", done));
  if (process.env.ON_TAKEN === "goes on") process.on("uncaughtException", (error) => console.error("[uncaughtException]", error));
  if (process.env.ON_TAKEN === "kestrel") {
    const kestrel = await boot({ config: { modules: [], triggers: [], http: { port, host: "127.0.0.1" } }, modules: {}, pipelines: [] });
    await kestrel.start().catch((error) => {
      consoleLogger.error("boot failed", { module: error.module, code: error.code, reason: error.reason });
      process.exit(1);
    });
  }
}
await import("./release.mjs");
`;

const SECOND_LISTENER = `import { appendFileSync } from "node:fs";
import { createServer } from "node:net";
setTimeout(() => process.exit(9), 60_000).unref();
appendFileSync(process.env.STARTS, process.env.PORT + "\\n");
console.error("listening on http://127.0.0.1:" + process.env.PORT);
const metrics = createServer();
await new Promise((done) => metrics.listen(0, "127.0.0.1", done));
if (process.env.ON_TAKEN === "goes on") process.on("uncaughtException", (error) => console.error("[metrics]", error));
createServer().listen(metrics.address().port, "127.0.0.1");
await import("./release.mjs");
`;

const MIGRATES_SLOWLY = `import { appendFileSync, existsSync } from "node:fs";
setTimeout(() => process.exit(9), 60_000).unref();
appendFileSync(process.env.STARTS, process.env.PORT + "\\n");
while (!existsSync(process.env.STARTS + ".go")) await new Promise((done) => setTimeout(done, 20));
await import("./release.mjs");
`;

const NEVER_LISTENS = `import { appendFileSync } from "node:fs";
appendFileSync(process.env.STARTS, process.env.PORT + "\\n");
setTimeout(() => process.exit(9), 60_000);
`;

function counterDatabase(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE counters ("id" TEXT PRIMARY KEY, "n" INTEGER);
    INSERT INTO counters VALUES ('hits', 0);
    CREATE TABLE pages ("id" TEXT PRIMARY KEY, "title" TEXT);
    INSERT INTO pages VALUES ('home', 'Home');
    CREATE TABLE content_migrations ("id" TEXT PRIMARY KEY, "appliedAt" INTEGER, "documents" INTEGER, "durationMs" INTEGER);`);
  db.close();
}

function standInBoot(out: string, extra: Record<string, string> = {}, timeoutSeconds = 120): LocalBootConfig {
  return {
    command: ["node", "stand-in.mjs"],
    dir: ".",
    env: { DB: "{database}", PORT: "{port}", BLOBS: "{blobs}", BUILD: "{build}", OUT: out, ...extra },
    readyPath: "/ready",
    timeoutSeconds,
  };
}

function counter(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return Number(boundaryCast<{ n: number }>(db.prepare("SELECT n FROM counters WHERE id = 'hits'").get(), "host").n);
  } finally {
    db.close();
  }
}

function workDir(): string {
  const work = tempDir("kestrel-ops-content-");
  dirs.push(work);
  return work;
}

function setup(extra: Record<string, string> = {}, timeoutSeconds?: number) {
  const work = workDir();
  const out = join(work, "env.json");
  const h = createUpdateHarness({ update: { localBoot: standInBoot(out, extra, timeoutSeconds) } });
  harnesses.push(h);
  writeFileSync(join(h.releaseDir, "stand-in.mjs"), STAND_IN);
  const database = join(work, "copy.sqlite");
  counterDatabase(database);
  return { h, out, database, blobsDir: join(work, "blobs") };
}

function setupTaken(taken: number, onTaken = "ends", script = PORT_TAKEN, timeoutSeconds?: number) {
  const starts = join(workDir(), "starts.txt");
  const prepared = setup({ STARTS: starts, TAKEN: String(taken), ON_TAKEN: onTaken }, timeoutSeconds);
  writeFileSync(join(prepared.h.releaseDir, "release.mjs"), STAND_IN);
  writeFileSync(join(prepared.h.releaseDir, "stand-in.mjs"), script);
  return {
    ...prepared,
    starts,
    ports: () => (existsSync(starts) ? readFileSync(starts, "utf8").trim().split("\n") : []),
  };
}

describe("content migrations through a local start of the release", () => {
  it("starts the release with exactly the configured environment, none of this process's credentials, and stops it", async () => {
    const { h, out, database, blobsDir } = setup({ MODE: "local" });
    const saved = { ...process.env };
    Object.assign(process.env, {
      AWS_ACCESS_KEY_ID: "AKIA-parent-process-key",
      AWS_SECRET_ACCESS_KEY: "parent-process-secret-value",
      OPS_SECRET_KEY: "another-parent-secret",
    });
    try {
      const ctx = await h.context();
      const withHost = { ...ctx, host: { localBootEnv: { SITE_MODE: "static", MODE: "from-host" } } };
      const result = await runContentMigrations(withHost, {
        database,
        blobsDir,
        expected: ["count-hits"],
        instanceState: [],
      });
      expect(result).toMatchObject({ ran: true, applied: ["count-hits"] });
      expect(result.bootMs).toBeGreaterThan(0);
      const seen = boundaryCast<Record<string, string>>(JSON.parse(readFileSync(out, "utf8")), "json");
      expect(
        Object.keys(seen)
          .filter((k) => k !== "__CF_USER_TEXT_ENCODING")
          .sort(),
      ).toEqual([
        "BLOBS",
        "BUILD",
        "DB",
        "KESTREL_BOOT_REPORT",
        "KESTREL_LOCAL_START",
        "MODE",
        "OUT",
        "PORT",
        "SITE_MODE",
      ]);
      expect(seen).toMatchObject({
        DB: database,
        BLOBS: blobsDir,
        MODE: "local",
        SITE_MODE: "static",
        BUILD: `kestrel-ops-local-${ctx.runId}`,
      });
      expect(Number(seen.PORT)).toBeGreaterThan(0);
      expect(JSON.stringify(seen)).not.toMatch(/parent-process|another-parent-secret/);
      expect(counter(database)).toBe(1);
      expect(ledgerIds(database)).toEqual(["count-hits"]);
      const port = Number(seen.PORT);
      await expect(fetch(`http://127.0.0.1:${port}/ready`)).rejects.toThrow();
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) Reflect.deleteProperty(process.env, key);
      Object.assign(process.env, saved);
    }
  });

  for (const [onTaken, how] of [
    ["ends", "ends with the error of Node"],
    ["goes on", "goes on without listening"],
    ["kestrel", "ends as kestrel start does"],
  ] as const) {
    it(`starts the release on another port when another process took its port and the release ${how}`, async () => {
      const { h, database, blobsDir, ports } = setupTaken(2, onTaken);
      expect(
        await runContentMigrations(await h.context(), {
          database,
          blobsDir,
          expected: ["count-hits"],
          instanceState: [],
        }),
      ).toMatchObject({ ran: true, applied: ["count-hits"] });
      expect(ports()).toHaveLength(3);
      expect(new Set(ports()).size).toBe(3);
      expect(counter(database)).toBe(1);
    });
  }

  it("refuses with exit 1 and names the cause when the port is taken at every start", async () => {
    const { h, database, blobsDir, ports } = setupTaken(100);
    const error = await runContentMigrations(await h.context(), {
      database,
      blobsDir,
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    expect(ports()).toHaveLength(5);
    expect(error instanceof OpsError ? [error.exitCode, error.element] : []).toEqual([1, "content-migrations"]);
    expect(error instanceof Error ? error.message : "").toBe(
      `the local start of the release found its port taken by another process 5 times in a row, the last time port ${ports().at(-1)}`,
    );
    expect(notesOf(error).hint).toBe(
      "run the command again; when it fails the same way, look for a program that opens many ports on this machine",
    );
  });

  it("does not take the answer of another process, which had the port for a moment, for the one of a release that still migrates", async () => {
    const { h, database, blobsDir, starts, ports } = setupTaken(0, "ends", MIGRATES_SLOWLY);
    writeFileSync(join(dirname(database), "boot-report.json"), "of an earlier start");
    const run = runContentMigrations(await h.context(), {
      database,
      blobsDir,
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    const port = await vi.waitFor(
      () => {
        expect(ports()).toHaveLength(1);
        return Number(ports()[0]);
      },
      { timeout: 20_000, interval: 10 },
    );
    let answers = 0;
    const foreign = createServer((_req, res) => {
      answers += 1;
      res.end();
    });
    await new Promise<void>((resolve) => foreign.listen(port, "127.0.0.1", resolve));
    await vi.waitFor(() => expect(answers).toBeGreaterThan(0), { timeout: 20_000, interval: 10 });
    foreign.closeAllConnections();
    await new Promise((resolve) => foreign.close(resolve));
    writeFileSync(`${starts}.go`, "");
    expect(await run).toMatchObject({ ran: true, applied: ["count-hits"] });
    expect(ports()).toHaveLength(1);
    expect(counter(database)).toBe(1);
  });

  it("accepts a release that goes on when a second listener of it finds its own port in use", async () => {
    const { h, database, blobsDir, ports } = setupTaken(0, "goes on", SECOND_LISTENER);
    expect(
      await runContentMigrations(await h.context(), {
        database,
        blobsDir,
        expected: ["count-hits"],
        instanceState: [],
      }),
    ).toMatchObject({ ran: true, applied: ["count-hits"] });
    expect(ports()).toHaveLength(1);
  });

  it("names the port of the second listener when that ends the release, and does not start it again", async () => {
    const { h, database, blobsDir, ports } = setupTaken(0, "ends", SECOND_LISTENER);
    const error = await runContentMigrations(await h.context(), {
      database,
      blobsDir,
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    const message = error instanceof OpsError ? error.message : "";
    expect(message).toContain(
      "the local start of the release ended before it was ready (exit code 1); its last output: ",
    );
    const taken = /EADDRINUSE: address already in use 127\.0\.0\.1:(\d+)/.exec(message)?.[1];
    expect(Number(taken)).toBeGreaterThan(0);
    expect(ports()).toHaveLength(1);
    expect(ports()).not.toContain(taken);
  });

  it("masks the secrets of the local start in the output it quotes, and nothing else", async () => {
    const { h, database, blobsDir } = setup({ SESSION_SECRET: "of-the-environment" });
    writeFileSync(
      join(h.releaseDir, "stand-in.mjs"),
      'console.error(["SESSION_SECRET", "SITE_LOGIN", "SITE_MODE"].map((name) => name + "=" + process.env[name]).join(" ")); process.exit(1);',
    );
    const ctx = {
      ...(await h.context()),
      host: { secretEnvNames: ["SITE_LOGIN"], localBootEnv: { SITE_LOGIN: "of-the-host", SITE_MODE: "static" } },
    };
    await expect(
      runContentMigrations(ctx, { database, blobsDir, expected: ["count-hits"], instanceState: [] }),
    ).rejects.toThrow("; its last output: SESSION_SECRET=[redacted] SITE_LOGIN=[redacted] SITE_MODE=static");
    expect(ctx.redactor.apply("of-the-environment of-the-host")).toBe("of-the-environment of-the-host");
  });

  it("masks a secret of several lines in the output it quotes, whole, quoted and line by line", async () => {
    const lines = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
      "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj",
      "AgMBAAE=",
      "-----END PRIVATE KEY-----",
    ];
    const { h, database, blobsDir } = setup({ SIGNING_KEY: lines.join("\n") });
    for (const printed of [
      "process.env.SIGNING_KEY",
      "JSON.stringify(process.env.SIGNING_KEY)",
      'process.env.SIGNING_KEY.split("\\n").map((line) => "    " + line).join("\\n")',
      '"x".repeat(7980) + "\\n" + process.env.SIGNING_KEY + "\\n" + "y".repeat(7990) + "\\nlast"',
      'process.env.SIGNING_KEY.split("\\n")[1] + "y".repeat(7980)',
    ]) {
      writeFileSync(
        join(h.releaseDir, "stand-in.mjs"),
        `console.error("cannot sign with " + ${printed}); process.exit(1);`,
      );
      const error: unknown = await runContentMigrations(await h.context(), {
        database,
        blobsDir,
        expected: ["count-hits"],
        instanceState: [],
      }).catch((caught: unknown) => caught);
      const message = error instanceof OpsError ? error.message : "";
      expect(message, printed).toContain("its last output: ");
      for (const line of lines.filter((l) => l.length >= 16))
        for (const part of [line.slice(0, 16), line.slice(-16)]) expect(message, printed).not.toContain(part);
      if (!printed.includes("split")) expect(message, printed).not.toContain("AgMBAAE=");
    }
  });

  it("names another process that answered in place of the release as the cause of a migration that is missing", async () => {
    const { h, database, blobsDir, ports } = setupTaken(0, "ends", NEVER_LISTENS, 10);
    const run = runContentMigrations(await h.context(), {
      database,
      blobsDir,
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    const port = await vi.waitFor(
      () => {
        expect(ports()).toHaveLength(1);
        return Number(ports()[0]);
      },
      { timeout: 20_000, interval: 10 },
    );
    const foreign = createServer((_req, res) => res.end());
    await new Promise<void>((resolve) => foreign.listen(port, "127.0.0.1", resolve));
    try {
      const error = await run;
      expect(error instanceof OpsError ? [error.exitCode, error.element, error.message] : []).toEqual([
        1,
        "content-migrations",
        `the local start ended without applying count-hits, so the stored documents are not converted: http://127.0.0.1:${port}/ready still answers with 200 after the release was stopped, so another process answers there: one that took the port, or a server the start command left running`,
      ]);
      expect(notesOf(error).hint).toBe(
        "run the command again, which starts the release on another port; when it fails the same way, check that update.localBoot.env switches the content migrations to apply, and that the migrations module is given the list of the project's migration files",
      );
    } finally {
      foreign.closeAllConnections();
      await new Promise((resolve) => foreign.close(resolve));
    }
  });

  it("names the events the start raised that no pipeline gets, and nothing when it raised none", async () => {
    const quiet = setup();
    const raising = setup({ RAISED: "news.converted news.counted" });
    for (const { h, database, blobsDir } of [quiet, raising])
      await runContentMigrations(await h.context(), {
        database,
        blobsDir,
        expected: ["count-hits"],
        instanceState: [],
      });
    const lost = ({ output }: UpdateHarness): string[] =>
      output.warn.filter((text) => text.includes("no pipeline gets it"));
    expect(lost(quiet.h)).toEqual([]);
    expect(lost(raising.h)).toEqual([
      expect.stringMatching(
        /^the start on the copy raised news\.converted, news\.counted for the content migrations count-hits, and no pipeline gets it: /,
      ),
    ]);
  });

  it("starts nothing when no content migration is pending", async () => {
    const { h, out, database, blobsDir } = setup();
    const ctx = await h.context();
    expect(await runContentMigrations(ctx, { database, blobsDir, expected: [], instanceState: [] })).toEqual({
      ran: false,
      applied: [],
      bootMs: null,
      undelivered: [],
    });
    expect(existsSync(out)).toBe(false);
    await runContentMigrations(ctx, { database, blobsDir, expected: ["count-hits"], instanceState: [] });
    rmSync(out);
    expect(
      await runContentMigrations(ctx, { database, blobsDir, expected: ["count-hits"], instanceState: [] }),
    ).toEqual({ ran: false, applied: [], bootMs: null, undelivered: [] });
    expect(existsSync(out)).toBe(false);
  });

  it("refuses with exit 2 a pending content migration when the environment names no local start", async () => {
    const h = createUpdateHarness();
    harnesses.push(h);
    const work = workDir();
    const database = join(work, "copy.sqlite");
    counterDatabase(database);
    const error = await runContentMigrations(await h.context(), {
      database,
      blobsDir: join(work, "blobs"),
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpsError);
    expect(error instanceof OpsError ? [error.exitCode, error.element] : []).toEqual([2, "update.localBoot"]);
    expect(error instanceof Error ? error.message : "").toContain("count-hits");
  });

  it("refuses with exit 1 a start that applied a migration the plan does not name, or ended before it was ready", async () => {
    const extra = setup({ EXTRA: "yes" });
    const unplanned = await runContentMigrations(await extra.h.context(), {
      database: extra.database,
      blobsDir: extra.blobsDir,
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    expect(unplanned instanceof OpsError ? [unplanned.exitCode, unplanned.message] : []).toEqual([
      1,
      expect.stringContaining("unplanned"),
    ]);
    const crashing = setup({ CRASH_MARK: join(workDir(), "crashed") });
    const crashed = await runContentMigrations(await crashing.h.context(), {
      database: crashing.database,
      blobsDir: crashing.blobsDir,
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    expect(crashed instanceof OpsError ? [crashed.exitCode, crashed.message] : []).toEqual([
      1,
      expect.stringContaining("signal SIGKILL"),
    ]);
  });

  it("names both causes when the local start became ready without applying a pending migration", async () => {
    const skipping = setup({ SKIP: "yes" });
    const error = await runContentMigrations(await skipping.h.context(), {
      database: skipping.database,
      blobsDir: skipping.blobsDir,
      expected: ["count-hits"],
      instanceState: [],
    }).catch((caught: unknown) => caught);
    expect(error instanceof OpsError ? [error.exitCode, error.element] : []).toEqual([1, "content-migrations"]);
    const message = error instanceof Error ? error.message : "";
    expect(message).toContain("became ready without applying count-hits");
    expect(message).toContain("so the stored documents are not converted");
    expect(notesOf(error).hint).toBe(
      "check that update.localBoot.env switches the content migrations to apply, and that the migrations module is given the list of the project's migration files",
    );
  });
});
