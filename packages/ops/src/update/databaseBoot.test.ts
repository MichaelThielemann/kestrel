import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOOT_REPORT_ENV as CORE_ENV, LOCAL_START_ENV as CORE_LOCAL } from "@michaelthielemann/kestrel";
import { BOOT_REPORT_ENV, LOCAL_START_ENV } from "./contentMigrations.ts";
import { localBootCheck } from "./databaseBoot.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const REPORT_FIX =
  "its host must write the report: kestrel start and the server of a host package of kestrel 7 do, and a server entry of your own passes localStart: localStartRequested() to boot() and calls writeBootReport(kestrel) of @michaelthielemann/kestrel after it";

const SERVER = (body: string): string => `import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
${body}
createServer((req, res) => { res.statusCode = req.url === "/ready" ? 200 : 404; res.end(); }).listen(Number(process.env.PORT), "127.0.0.1");
`;

async function check(script: string, timeoutSeconds = 30) {
  const h = createUpdateHarness({
    update: {
      localBoot: {
        command: ["node", "server.mjs"],
        dir: ".",
        env: { DB: "{database}", PORT: "{port}" },
        readyPath: "/ready",
        timeoutSeconds,
      },
    },
  });
  harnesses.push(h);
  mkdirSync(h.releaseDir, { recursive: true });
  writeFileSync(join(h.releaseDir, "server.mjs"), script);
  const ctx = await h.context({});
  const database = ctx.workspace.path("source.db");
  writeFileSync(database, "not touched");
  return { run: localBootCheck(() => ctx), database, ctx, portFile: join(h.releaseDir, "port.txt") };
}

describe("the check of a database copy by the local start of the release", { timeout: 30_000 }, () => {
  it("uses the variable the core hosts write the report for", () => {
    expect(BOOT_REPORT_ENV).toBe(CORE_ENV);
  });

  it("starts the release with the switch that keeps its scheduler and event consumers off", async () => {
    expect(LOCAL_START_ENV).toBe(CORE_LOCAL);
    const { run, database } = await check(
      SERVER(
        `writeFileSync(process.env.${BOOT_REPORT_ENV}, JSON.stringify({ schema: 1, localStart: true, warnings: [{ module: "probe", check: "env", message: String(process.env.${LOCAL_START_ENV}), stopsDeploy: true }] }));`,
      ),
    );
    expect((await run(database)).problems).toEqual([{ module: "probe", check: "env", message: "1" }]);
  });

  it("reads the warnings that stop a deploy from the report once the start is ready, and starts a copy", async () => {
    const report = SERVER(
      `const report = process.env.${BOOT_REPORT_ENV}; writeFileSync(process.env.DB + ".seen", "yes"); writeFileSync(report, JSON.stringify({ schema: 1, localStart: true, namedTables: [{ module: "a/b", instanceState: ["b_index"], settled: ["b"] }, { module: 7, settled: ["c"] }], warnings: [{ module: "a/b", check: "c", message: "m", hint: "h", stopsDeploy: true }, { module: "a/b", check: "e", message: "o", stopsDeploy: true }, { module: "a/b", check: "d", message: "n", stopsDeploy: false }] }));`,
    );
    const { run, database } = await check(report);
    const { started, ...found } = await run(database);
    expect(found).toEqual({
      problems: [
        { module: "a/b", check: "c", message: "m", hint: "h" },
        { module: "a/b", check: "e", message: "o" },
      ],
      refusal: null,
    });
    expect(started?.named).toEqual([{ module: "a/b", instanceState: ["b_index"], settled: ["b"] }]);
    expect(started?.bootMs).toBeGreaterThan(0);
    expect(started?.file).not.toBe(database);
    expect(readFileSync(started?.file ?? "", "utf8")).toBe("not touched");
  });

  it("refuses when the start ends before it is ready", async () => {
    const { run, database } = await check(`process.stderr.write("boot failed: no table"); process.exit(1);`);
    const result = await run(database);
    expect(result.problems).toEqual([]);
    expect(result.refusal).toContain("ended before it was ready");
    expect(result.refusal).toContain("boot failed: no table");
  });

  it("refuses when the release becomes ready without a report", async () => {
    const { run, database } = await check(SERVER(""), 10);
    expect((await run(database)).refusal).toBe(
      `the release became ready without writing its boot report to the file ${BOOT_REPORT_ENV} names; ${REPORT_FIX}`,
    );
  });

  it.each([
    ["false", "localStart: false, "],
    ["missing", ""],
  ])("refuses when the report does not say that the start is a local one: localStart %s", async (_state, member) => {
    const { run, database } = await check(
      SERVER(
        `writeFileSync(process.env.${BOOT_REPORT_ENV}, JSON.stringify({ schema: 1, ${member}warnings: [{ module: "a/b", check: "c", message: "m", stopsDeploy: true }] }));`,
      ),
    );
    expect(await run(database)).toEqual({
      problems: [],
      refusal:
        "the boot report of the release does not say that this is a local start: its host does not pass localStart to boot(), so the scheduler, the event consumers and the modules ran as on the deployed app. When the configuration names the store of the deployed app, the replica there can hold a newer generation made from the copy, which a start of the deployed app on an empty disk restores; run a pipeline with the step replication.snapshot on the deployed app before it restarts, then pass localStart: localStartRequested() to boot() in the host",
    });
  });

  it("names another process that answered in place of the release as the cause of a missing report", async () => {
    const { run, database, portFile } = await check(
      `import { writeFileSync } from "node:fs"; writeFileSync("port.txt", process.env.PORT + "\\n"); setTimeout(() => process.exit(9), 60_000);`,
      10,
    );
    const checked = run(database);
    const port = await vi.waitFor(
      () =>
        Number(
          /^(\d+)\n/.exec(readFileSync(portFile, "utf8"))?.[1] ?? expect.unreachable("the port is not written yet"),
        ),
      { timeout: 20_000, interval: 10 },
    );
    const foreign = createServer((_req, res) => res.end());
    await new Promise<void>((resolve) => foreign.listen(port, "127.0.0.1", resolve));
    try {
      expect(await checked).toEqual({
        problems: [],
        refusal: `the release ended without writing its boot report: http://127.0.0.1:${port}/ready still answers with 200 after the release was stopped, so another process answers there: one that took the port, or a server the start command left running; run the command again, which starts the release on another port; when it fails the same way, ${REPORT_FIX}`,
      });
    } finally {
      foreign.closeAllConnections();
      await new Promise((resolve) => foreign.close(resolve));
    }
  });

  it("never starts the file it was given", async () => {
    const { run, database } = await check(
      SERVER(
        `writeFileSync(process.env.DB, "changed"); writeFileSync(process.env.${BOOT_REPORT_ENV}, JSON.stringify({ schema: 1, localStart: true, warnings: [] }));`,
      ),
    );
    await run(database);
    expect((await import("node:fs")).readFileSync(database, "utf8")).toBe("not touched");
  });
});
