import { describe, expect, it } from "vitest";
import { countingStore } from "./countingStore.fixture.ts";
import { Journal, listRuns, type RunSummary } from "./journal.ts";
import { parseJson } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { Redactor } from "./redact.ts";
import { READ_GROUP_SIZE, type ObjectStore } from "./store.ts";

const LOCATION = "kestrel-backups/";
const RUNS = 300;

async function sequentialRuns(store: ObjectStore): Promise<RunSummary[]> {
  const byRun = new Map<string, RunSummary>();
  for (const info of await store.list(`${LOCATION}runs/`)) {
    const m = /^runs\/([^/]+)\/(\d{6})-(.+)-(started|done|failed|skipped)\.json$/.exec(info.key.slice(LOCATION.length));
    if (!m) continue;
    const runId = m[1] ?? "";
    const step = m[3] ?? "";
    let run = byRun.get(runId);
    if (!run) {
      run = {
        runId,
        command: "",
        env: null,
        startedAt: info.lastModified,
        lastAt: info.lastModified,
        finished: false,
        backups: [],
      };
      byRun.set(runId, run);
    }
    run.lastAt = Math.max(run.lastAt, info.lastModified);
    run.startedAt = Math.min(run.startedAt, info.lastModified);
    if (step === "run-done" || step === "run-failed") run.finished = true;
    if (step === "run" || /-backup$/.test(step) || step === "backup") {
      const data = await store.get(info.key);
      const entry: unknown = data === null ? null : parseJson(data);
      const payload: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "data") : null;
      if (typeof payload === "object" && payload !== null) {
        const command: unknown = Reflect.get(payload, "command");
        const backup: unknown = Reflect.get(payload, "backupId");
        const env: unknown = Reflect.get(payload, "env");
        if (typeof command === "string") run.command = command;
        if (typeof command === "string" && typeof env === "string") run.env = env;
        if (typeof backup === "string" && !run.backups.includes(backup)) run.backups.push(backup);
      }
    }
  }
  return [...byRun.values()].sort((a, b) => a.startedAt - b.startedAt);
}

async function manyRuns(): Promise<MemoryBucket> {
  let now = 1_000;
  const bucket = new MemoryBucket("many-runs", { clock: () => now });
  const store = memoryStore(bucket);
  for (let i = 0; i < RUNS; i++) {
    now += 1000;
    const journal = new Journal(`run${String(i).padStart(4, "0")}`, store, LOCATION, new Redactor(), () => now, null);
    await journal.record("run", "started", { command: i % 3 === 0 ? "restore" : "backup create", env: "prod" });
    if (i % 4 === 0) await journal.record("run", "started", { command: "backup prune", env: "prod" });
    await journal.record("backup", "started", { backupId: `prod-${i}` });
    if (i % 5 === 0) await journal.record("backup", "done", { backupId: `prod-${i}` });
    if (i % 7 !== 0) await journal.finish(true, {});
  }
  return bucket;
}

describe("listRuns", () => {
  it("returns what reading every entry one after the other returns, with at most one group of reads in flight and two listings", async () => {
    const bucket = await manyRuns();
    const reference = await sequentialRuns(memoryStore(bucket));
    const counted = countingStore(memoryStore(bucket));
    const listed = await listRuns(counted.store, LOCATION, { delayMs: 1, attempts: 10 });
    expect(listed).toEqual(reference);
    expect(listed).toHaveLength(RUNS);
    expect(counted.counts.peakGets).toBeGreaterThan(1);
    expect(counted.counts.peakGets).toBeLessThanOrEqual(READ_GROUP_SIZE);
    expect(counted.counts.lists).toBe(2);
  });

  it("takes the command of the later run entry of a run, and collects its backup ids in the order of the entries", async () => {
    const bucket = await manyRuns();
    const listed = await listRuns(memoryStore(bucket), LOCATION);
    const prune = listed.find((run) => run.runId === "run0004");
    expect(prune).toMatchObject({ command: "backup prune", backups: ["prod-4"], finished: true });
    const restore = listed.find((run) => run.runId === "run0003");
    expect(restore).toMatchObject({ command: "restore", backups: ["prod-3"] });
    const open = listed.find((run) => run.runId === "run0007");
    expect(open?.finished).toBe(false);
  });
});
