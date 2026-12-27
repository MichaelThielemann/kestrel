import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateSettings } from "../environments.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { jsonBytes } from "../layout.ts";
import type { ObjectStore } from "../store.ts";
import { runUpdate } from "./command.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";
import { latestDeployRun } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { planHash, versionSet } from "./plan.ts";
import type { UpdatePlan, UpdateReceipt, UpdateRun } from "./types.ts";
import type * as Storages from "./storages.ts";

vi.mock("./storages.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof Storages>()),
  releaseStorages: async () => [],
}));

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const RELEASE = { "@michaelthielemann/kestrel": "6.0.0", "@michaelthielemann/kestrel-replication-sqlite": "6.0.0" };

function signalOnPut(store: ObjectStore, signals: EventEmitter, matches: (key: string) => boolean): ObjectStore {
  let sent = false;
  return {
    ...store,
    id: store.id,
    locate: (key) => store.locate(key),
    list: (prefix) => store.list(prefix),
    head: (key) => store.head(key),
    get: (key) => store.get(key),
    read: (key, options) => store.read(key, options),
    copy: (source, key, options) => store.copy(source, key, options),
    delete: (key) => store.delete(key),
    put: async (key, data, options) => {
      await store.put(key, data, options);
      if (!sent && matches(key)) {
        sent = true;
        signals.emit("SIGTERM");
      }
    },
  };
}

const POLL = { delayMs: 5, attempts: 200 };

interface CommandOptions {
  signals?: EventEmitter;
  store?: ObjectStore;
}

async function runningApp(update: Partial<UpdateSettings> = {}) {
  const h = createUpdateHarness({ update });
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  const plan: UpdatePlan = {
    versions: { from: null, to: versionSet(RELEASE) },
    storage: [],
    content: [],
    questions: [],
  };
  const hash = planHash(plan);
  const receipt: UpdateReceipt = {
    schema: "kestrel-ops/update-receipt@1",
    env: "prod",
    runId: "prep01",
    createdAt: 1,
    tool: { name: "@michaelthielemann/kestrel-ops", version: "0.0.0-test" },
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
  await h.store.put(LOCATION + updateKeys.receipt("prod", hash, "prep01"), jsonBytes(receipt));
  const answers = join(h.root, "answers.json");
  writeFileSync(answers, JSON.stringify({ "unsealed-stop": "accept" }));
  const command = async (
    args: string[],
    { signals = new EventEmitter(), store = h.store }: CommandOptions = {},
  ): Promise<{ code: number; stderr: string }> => {
    let stderr = "";
    const code = await runUpdate([...args, "--env", "prod", "--yes", "--answers", answers], {
      cwd: h.root,
      env: {},
      stdout: () => undefined,
      stderr: (text) => {
        stderr += text;
      },
      targets: { "fake-update": () => h.target },
      stores: () => store,
      stateRoot: join(h.root, "state"),
      poll: POLL,
      project: { versions: RELEASE, lockfileSha256: null },
      ...(update.localBoot === undefined ? { checkDatabase: async () => ({ problems: [], refusal: null }) } : {}),
      signals,
    });
    return { code, stderr };
  };
  const latest = async (): Promise<UpdateRun> => {
    const run = await latestDeployRun({ backups: h.store, location: LOCATION, poll: POLL }, "prod");
    if (run === null) throw new Error("no deploy run");
    return run;
  };
  return { h, command, latest };
}

async function interruptedDeploy(
  matches: (key: string) => boolean,
): Promise<{ h: UpdateHarness; run: UpdateRun; stderr: string }> {
  const { h, command, latest } = await runningApp();
  const signals = new EventEmitter();
  const { code, stderr } = await command(["deploy"], { signals, store: signalOnPut(h.store, signals, matches) });
  expect(code).toBe(1);
  expect(stderr).toContain("interrupted by SIGTERM");
  return { h, run: await latest(), stderr };
}

const SECOND_START_WAITS = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
setTimeout(() => process.exit(9), 60_000).unref();
appendFileSync("starts.txt", "started\\n");
writeFileSync(process.env.KESTREL_BOOT_REPORT, JSON.stringify({ schema: 1, localStart: true, warnings: [] }));
if (readFileSync("starts.txt", "utf8").split("\\n").length === 3) setInterval(() => undefined, 1000);
else createServer((_req, res) => res.end()).listen(Number(process.env.PORT), "127.0.0.1");
`;

describe("a deploy interrupted after the stop", { timeout: 60_000 }, () => {
  it("says that the app is stopped, that a start by hand keeps the run from going on, and which command continues or ends the run", async () => {
    const { h, run, stderr } = await interruptedDeploy(
      (key) => key.startsWith(`${PREFIXES.replica}gen/`) && key.endsWith("/snapshot.db"),
    );
    expect(run.state).toBe("down");
    expect((await h.target.status()).state).toBe("stopped");
    expect(stderr).toContain("the app is stopped, and a start by hand keeps the run from going on");
    expect(stderr).toContain(`update resume --env prod --run ${run.runId}`);
    expect(stderr).toContain(`update abort --env prod --run ${run.runId}`);
  });

  it("counts no call of the target as failed that ends after the signal, with whatever adapter", async () => {
    const { h, command, latest } = await runningApp();
    const signals = new EventEmitter();
    const apply = h.target.applyReleaseConfiguration.bind(h.target);
    h.target.applyReleaseConfiguration = async () => {
      signals.emit("SIGTERM");
      throw new Error("the program of the platform ended");
    };
    const { code, stderr } = await command(["deploy"], { signals });
    const run = await latest();
    expect(code).toBe(1);
    expect(stderr).toContain(
      `warning: the running step failed after the signal: the program of the platform ended\nerror: interrupted by SIGTERM; the app is stopped, and a start by hand keeps the run from going on; update resume --env prod --run ${run.runId} continues the run`,
    );
    expect(run.records.filter((r) => r.step === "swap").map((r) => r.state)).toEqual(["started"]);
    h.target.applyReleaseConfiguration = apply;
    expect((await command(["resume"])).code).toBe(0);
    expect((await latest()).state).toBe("verified");
  });

  it("deletes no droplet of the previous release whose bits it did not save", async () => {
    const { h, command, latest } = await runningApp();
    const previous = h.target.current;
    const signals = new EventEmitter();
    const save = h.target.saveDroplet.bind(h.target);
    h.target.saveDroplet = async (guid, file) => {
      signals.emit("SIGTERM");
      return save(guid, file);
    };
    const { code, stderr } = await command(["deploy"], { signals });
    expect(code).toBe(1);
    expect(stderr).toContain(
      `error: interrupted by SIGTERM; the new release is verified, but retiring the previous releases failed: it was interrupted`,
    );
    expect((await h.target.listDroplets()).map((d) => d.guid)).toContain(previous);
    expect((await command(["resume"])).code).toBe(0);
    expect((await h.target.listDroplets()).map((d) => d.guid)).not.toContain(previous);
    expect((await latest()).records.filter((r) => r.step === "retire").at(-1)?.data.savedDroplet).toContain(previous);
  });

  it("goes on with update resume when the signal arrives while the release is started on this machine", async () => {
    const { h, command, latest } = await runningApp({
      localBoot: {
        command: ["node", "server.mjs"],
        dir: ".",
        env: { PORT: "{port}" },
        readyPath: "/",
        timeoutSeconds: 30,
      },
    });
    writeFileSync(join(h.releaseDir, "server.mjs"), SECOND_START_WAITS);
    const starts = join(h.releaseDir, "starts.txt");
    const signals = new EventEmitter();
    const deploy = command(["deploy"], { signals });
    await vi.waitFor(() => expect(readFileSync(starts, "utf8")).toBe("started\nstarted\n"), {
      timeout: 30_000,
      interval: 10,
    });
    signals.emit("SIGINT");
    const { code, stderr } = await deploy;
    const run = await latest();
    expect(code).toBe(1);
    expect(stderr).toContain(
      `interrupted by SIGINT; the app is stopped, and a start by hand keeps the run from going on; update resume --env prod --run ${run.runId} continues the run`,
    );
    expect(run.records.filter((r) => r.step === "database-check").map((r) => r.state)).toEqual(["started"]);
    expect(run.state).toBe("down");
    const resumed = await command(["resume"]);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect((await latest()).state).toBe("verified");
  });
});

describe("a deploy interrupted before the stop", { timeout: 60_000 }, () => {
  it("stops nothing and leaves no open run when the signal arrives right before the stop", async () => {
    const { h, run, stderr } = await interruptedDeploy((key) => key.endsWith("-stop-started.json"));
    expect(h.target.actions).not.toContain("stop");
    expect((await h.target.status()).state).toBe("started");
    expect(run.state).toBe("untouched");
    expect(stderr).toContain("interrupted by SIGTERM; the app was not stopped, and production is unchanged\n");
  });
});
