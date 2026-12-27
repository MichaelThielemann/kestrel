import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, LOCATION, type Harness } from "./harness.fixture.ts";
import { backupId, jsonBytes, keys } from "./layout.ts";
import { BEAT_MS } from "./lock.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

interface Scene {
  h: Harness;
  bucket: MemoryBucket;
  shift(ms: number): void;
  clock: () => number;
  status(): Promise<{ code: number; json: Record<string, unknown>; stderr: string }>;
}

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

async function scene(
  options: { start?: boolean; environment?: (prod: Record<string, unknown>) => void } = {},
): Promise<Scene> {
  let offset = 0;
  const clock = (): number => Date.now() + offset;
  const bucket = new MemoryBucket("status", { clock });
  const h = createHarness({ store: memoryStore(bucket) });
  harnesses.push(h);
  if (options.start !== false) {
    await h.app.start();
    await h.app.seed();
    await h.app.sync();
  }
  if (options.environment !== undefined)
    h.editEnvironments((file) => options.environment?.(file.environments.prod ?? {}));
  return {
    h,
    bucket,
    shift: (ms) => {
      offset += ms;
    },
    clock,
    status: () => h.run(["status", "--json"], { clock }),
  };
}

const problemsOf = (json: Record<string, unknown>): string[] =>
  Array.isArray(json.problems) ? json.problems.map(String) : [];
const warningsOf = (json: Record<string, unknown>): string[] =>
  Array.isArray(json.warnings) ? json.warnings.map(String) : [];

function writeLock(s: Scene, runId: string, command: string, beatsAgo: number[]): void {
  const write = (ago: number, what: "start" | "beat"): void => {
    s.shift(-ago);
    const at = s.clock();
    s.bucket.write(
      LOCATION + keys.lock(runId, at, what),
      jsonBytes(what === "start" ? { runId, command, host: "ci-agent", pid: 4242, at } : { runId, at }),
      "put",
    );
    s.shift(ago);
  };
  write(Math.max(...beatsAgo) + BEAT_MS, "start");
  for (const ago of beatsAgo) write(ago, "beat");
}

function writeJournal(
  s: Scene,
  runId: string,
  entries: Array<{ step: string; state: string; data?: Record<string, unknown> }>,
): void {
  entries.forEach((entry, i) => {
    s.bucket.write(
      LOCATION + keys.journal(runId, i + 1, entry.step, entry.state),
      jsonBytes({ runId, seq: i + 1, step: entry.step, state: entry.state, at: s.clock(), data: entry.data ?? {} }),
      "put",
    );
  });
}

describe("status of the replica of a running app", () => {
  it("reports a replica with synced.json as it reports one without", async () => {
    const s = await scene();
    const before = await s.status();
    const snapshot = [...s.bucket.objects.keys()]
      .filter((key) => key.endsWith("/snapshot.db"))
      .sort()
      .at(-1);
    if (snapshot === undefined) throw new Error("the replica holds no snapshot");
    s.bucket.write(
      snapshot.replace("snapshot.db", "synced.json"),
      jsonBytes({ lineage: 1, lastFrame: 1, segments: 1, at: s.clock() }),
      "put",
    );
    const after = await s.status();
    const shown = (json: Record<string, unknown>): string =>
      JSON.stringify(json.replica).replace(/"ageMs":\d+/, '"ageMs":0');
    expect(shown(after.json)).toBe(shown(before.json));
    expect([after.code, after.json.problems, after.json.warnings, after.stderr]).toEqual([
      before.code,
      before.json.problems,
      before.json.warnings,
      before.stderr,
    ]);
  });

  it("warns without a configured limit, with exit 0 and the age in the JSON", async () => {
    const s = await scene();
    s.shift(30 * HOUR);
    const report = await s.status();
    expect(report.code).toBe(0);
    expect(report.json.ok).toBe(true);
    expect(report.json.problems).toEqual([]);
    const warnings = warningsOf(report.json);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("app.replicaMaxAgeHours (26 for");
    expect(report.stderr).toContain("app.replicaMaxAgeHours (26 for");
    expect(Number(Reflect.get(Object(report.json.replica), "ageMs"))).toBeGreaterThan(29 * HOUR);
  });

  it("is a problem with exit 1 once app.replicaMaxAgeHours is set and the newest generation is older", async () => {
    const s = await scene({ environment: (prod) => Reflect.set(Object(prod.app), "replicaMaxAgeHours", 12) });
    s.shift(11 * HOUR);
    expect((await s.status()).code).toBe(0);
    s.shift(2 * HOUR);
    const report = await s.status();
    expect(report.code).toBe(1);
    expect(report.json.ok).toBe(false);
    expect(problemsOf(report.json)).toEqual([expect.stringContaining("over app.replicaMaxAgeHours (12)")]);
    expect(warningsOf(report.json)).toEqual([]);
  });

  it("replaces the default limit with the configured one in both directions", async () => {
    const s = await scene({ environment: (prod) => Reflect.set(Object(prod.app), "replicaMaxAgeHours", 48) });
    s.shift(30 * HOUR);
    const report = await s.status();
    expect(report.code).toBe(0);
    expect(warningsOf(report.json)).toEqual([]);
    expect(problemsOf(report.json)).toEqual([]);
  });

  it("is no finding for a stopped target, a fresh generation or a generation stamped after the clock", async () => {
    const fresh = await scene({ environment: (prod) => Reflect.set(Object(prod.app), "replicaMaxAgeHours", 1) });
    expect((await fresh.status()).json).toMatchObject({ ok: true, problems: [], warnings: [] });
    fresh.shift(-2 * 24 * HOUR);
    const ahead = await fresh.status();
    expect(ahead.code).toBe(0);
    expect(Number(Reflect.get(Object(ahead.json.replica), "ageMs"))).toBeLessThan(0);

    const stopped = await scene({ environment: (prod) => Reflect.set(Object(prod.app), "replicaMaxAgeHours", 1) });
    await stopped.h.app.stop();
    stopped.shift(5 * 24 * HOUR);
    const report = await stopped.status();
    expect(report.code).toBe(0);
    expect(report.json).toMatchObject({ problems: [], warnings: [] });
  });
});

describe("status of backups, clock and locks", () => {
  it("reports the newest verified backup as a problem once it is older than backups.maxAgeHours, and not without the field", async () => {
    const s = await scene({ environment: (prod) => Reflect.set(Object(prod.backups), "maxAgeHours", 2) });
    const created = await s.h.run(["backup", "create", "--json"], { clock: s.clock });
    expect(created.code).toBe(0);
    expect((await s.status()).code).toBe(0);
    s.shift(3 * HOUR);
    await s.h.app.stop();
    const report = await s.status();
    expect(report.code).toBe(1);
    expect(problemsOf(report.json)).toEqual([expect.stringContaining("over backups.maxAgeHours (2)")]);

    s.h.editEnvironments((file) => {
      const backups = file.environments.prod?.backups;
      if (typeof backups === "object" && backups !== null) Reflect.deleteProperty(backups, "maxAgeHours");
    });
    expect((await s.status()).code).toBe(0);
  });

  it("is a problem when no verified backup exists and backups.maxAgeHours is set", async () => {
    const s = await scene({ environment: (prod) => Reflect.set(Object(prod.backups), "maxAgeHours", 2) });
    const report = await s.status();
    expect(report.code).toBe(1);
    expect(problemsOf(report.json)).toEqual([expect.stringContaining("no verified backup exists")]);
  });

  it("does not take an unverified backup for a recent one", async () => {
    const s = await scene({ environment: (prod) => Reflect.set(Object(prod.backups), "maxAgeHours", 2) });
    const id = backupId("prod", s.clock(), "manual", "00aa");
    s.bucket.write(
      LOCATION + keys.manifest(id),
      jsonBytes({ schema: "kestrel-ops/backup@1", id, versions: {} }),
      "put",
    );
    s.bucket.write(LOCATION + keys.blobs(id), new Uint8Array(), "put");
    s.bucket.write(LOCATION + keys.site(id), new Uint8Array(), "put");
    expect((await s.status()).code).toBe(1);
  });

  it("is a problem when the store's clock is more than 30 s off this machine's", async () => {
    const s = await scene();
    const skewed = await s.h.run(["status", "--json"], { clock: () => s.clock() + 5 * MINUTE });
    expect(skewed.code).toBe(1);
    expect(problemsOf(skewed.json)).toEqual([expect.stringContaining("off this machine's (limit 30 s)")]);
    expect((await s.status()).code).toBe(0);
  });

  it("does not count a running scheduled backup, with a fresh lock and an open journal, as a problem", async () => {
    const s = await scene();
    writeLock(s, "run-backup", "backup create", [BEAT_MS, 2 * BEAT_MS]);
    writeJournal(s, "run-backup", [{ step: "run", state: "started", data: { command: "backup create", env: "prod" } }]);
    const report = await s.status();
    expect(report.code).toBe(0);
    expect(report.json.problems).toEqual([]);
    expect(report.json.locks).toHaveLength(1);
    expect(report.json.openRuns).toHaveLength(1);
  });

  it("is a problem when a lock has missed three heartbeats", async () => {
    const s = await scene();
    writeLock(s, "run-lost", "backup create", [4 * BEAT_MS]);
    const report = await s.status();
    expect(report.code).toBe(1);
    expect(problemsOf(report.json)).toEqual([
      expect.stringContaining("run run-lost (backup create) on ci-agent holds a lock without a heartbeat for 40 min"),
    ]);
  });
});

describe("status of update runs", () => {
  const opened = (
    command: string,
    extra: Record<string, unknown> = {},
  ): { step: string; state: string; data: Record<string, unknown> } => ({
    step: "run",
    state: "started",
    data: { command, env: "prod", ...extra },
  });

  it("names an open update run no live process continues, with the command it needs next", async () => {
    const s = await scene();
    writeJournal(s, "update-halted", [
      opened("update deploy"),
      { step: "verify", state: "done", data: { verdict: "unverifiable" } },
    ]);
    const report = await s.status();
    expect(report.code).toBe(1);
    expect(problemsOf(report.json)).toEqual([
      expect.stringContaining(
        "update run update-halted is halted and no process of it is running; next: kestrel update resume --env prod --run update-halted",
      ),
    ]);
  });

  it("is no problem while the run's own lock beats, or the lock of a resume process recorded in its journal", async () => {
    const s = await scene();
    writeJournal(s, "update-own", [opened("update deploy")]);
    writeLock(s, "update-own", "update deploy", [BEAT_MS]);
    writeJournal(s, "update-resumed", [
      opened("update deploy"),
      { step: "verify", state: "done", data: { verdict: "unverifiable" } },
      opened("update resume", { process: "resume-process" }),
    ]);
    writeLock(s, "resume-process", "update resume", [BEAT_MS]);
    const report = await s.status();
    expect(report.code).toBe(0);
    expect(report.json.problems).toEqual([]);
  });

  it("names the run when only a lock of its own process is stale", async () => {
    const s = await scene();
    writeJournal(s, "update-dead", [opened("update deploy")]);
    writeLock(s, "update-dead", "update deploy", [5 * BEAT_MS]);
    const report = await s.status();
    expect(report.code).toBe(1);
    const problems = problemsOf(report.json);
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain(
      "update run update-dead is deploying and no process of it is running; next: kestrel update abort --env prod --run update-dead",
    );
  });

  it("ignores runs in a closed state and prepared runs", async () => {
    const s = await scene();
    writeJournal(s, "update-done", [
      opened("update deploy"),
      { step: "verify", state: "done", data: { verdict: "passed" } },
      { step: "accept", state: "done" },
    ]);
    writeJournal(s, "update-prepared", [
      opened("update prepare", { phase: "prepare" }),
      { step: "receipt", state: "done", data: { phase: "prepare" } },
    ]);
    expect((await s.status()).code).toBe(0);
  });
});

describe("status of what a running app still builds", () => {
  const servers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of servers.splice(0)) await close();
  });

  async function answering(body: string): Promise<Scene> {
    const s = await scene();
    const server = createServer((_request, response) => response.end(body));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    servers.push(() => new Promise((done) => server.close(() => done())));
    const address = server.address();
    s.h.app.readyUrl = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}/health`;
    return s;
  }

  it("names the work and how far it is as a warning, and ends with exit 0", async () => {
    const s = await answering(
      JSON.stringify({ ok: true, restartRequired: false, progress: [{ what: "reference index", percent: 48 }] }),
    );
    const { code, json, stderr } = await s.status();
    expect(json.building).toEqual([{ what: "reference index", percent: 48 }]);
    expect(warningsOf(json)).toContain(
      "the app is still building its reference index (48 %) and refuses the requests that need it with 503 until it is complete; a scheduled run it refuses does its work at its next schedule",
    );
    expect(stderr).toContain("still building its reference index (48 %)");
    expect(code).toBe(0);
  });

  it("says that the last attempt failed", async () => {
    const s = await answering(JSON.stringify({ progress: [{ what: "reference index", percent: 3, failed: true }] }));
    const { json } = await s.status();
    expect(json.building).toEqual([{ what: "reference index", percent: 3, failed: true }]);
    expect(warningsOf(json).join("\n")).toContain("could not build its reference index (3 %)");
  });

  it("reports nothing that is still built once the answer lists nothing", async () => {
    const { json } = await (await answering(JSON.stringify({ ok: true, restartRequired: false }))).status();
    expect(json.building).toEqual([]);
    expect(warningsOf(json).filter((warning) => warning.includes("building"))).toEqual([]);
  });

  it.each([
    ["text", "ready", null],
    ["a list", "[]", null],
    [
      "entries of another shape",
      JSON.stringify({
        progress: ["index", { what: "index" }, { what: "\u001b[2Jindex", percent: 5 }, { what: "index", percent: 500 }],
      }),
      [],
    ],
  ])("takes nothing from an answer with %s", async (_name, body, building) => {
    expect((await (await answering(body)).status()).json.building).toEqual(building);
  });

  it("does not know it without a readiness URL and for a stopped app", async () => {
    expect((await (await scene()).status()).json.building).toBeNull();
    const stopped = await answering(JSON.stringify({ progress: [{ what: "reference index", percent: 48 }] }));
    await stopped.h.app.stop();
    expect((await stopped.status()).json.building).toBeNull();
  });
});
