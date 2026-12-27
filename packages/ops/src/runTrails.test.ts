import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createHarness, LOCATION } from "./harness.fixture.ts";
import { backupId, jsonBytes, keys } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";

const DAY = 24 * 60 * 60 * 1000;
const PRESENT = Date.parse("2026-10-01T00:00:00Z");

interface RunSpec {
  command: string;
  env?: string;
  daysAgo: number;
  finished?: boolean;
  backupId?: string;
  lock?: boolean;
}

function setup(retention?: Record<string, number>) {
  let now = PRESENT;
  const bucket = new MemoryBucket("run-trails", { clock: () => now });
  const h = createHarness({ store: memoryStore(bucket) });
  if (retention !== undefined) {
    h.editEnvironments((file) => {
      const backups = file.environments.prod?.backups;
      if (typeof backups === "object" && backups !== null) Reflect.set(backups, "retention", retention);
    });
  }
  const at = (daysAgo: number): number => PRESENT - daysAgo * DAY;
  const writeRun = (runId: string, spec: RunSpec): void => {
    now = at(spec.daysAgo);
    let seq = 0;
    const entry = (step: string, state: string, data: Record<string, unknown>): void => {
      seq += 1;
      bucket.write(
        LOCATION + keys.journal(runId, seq, step, state),
        jsonBytes({ runId, seq, step, state, at: now, data }),
        "put",
      );
    };
    if (spec.lock !== false)
      bucket.write(LOCATION + keys.lock(runId, now, "start"), jsonBytes({ runId, command: spec.command }), "put");
    entry("run", "started", { command: spec.command, env: spec.env ?? "prod" });
    if (spec.backupId !== undefined) entry("backup", "done", { backupId: spec.backupId });
    if (spec.finished !== false) entry("run-done", "done", {});
    if (spec.lock !== false) bucket.write(LOCATION + keys.lock(runId, now, "released"), jsonBytes({ runId }), "put");
    now = PRESENT;
  };
  const trail = (runId: string): string[] =>
    [...bucket.objects.keys()].filter(
      (key) => key.startsWith(`${LOCATION}runs/${runId}/`) || key.startsWith(`${LOCATION}locks/${runId}/`),
    );
  const prune = async (dryRun: boolean) => {
    const result = await h.run(["backup", "prune", dryRun ? "--dry-run" : "--yes", "--json"], { clock: () => now });
    return { ...result, runs: boundaryCast<string[]>(result.json.runs ?? [], "json") };
  };
  return { h, bucket, at, writeRun, trail, prune, setNow: (value: number) => (now = value) };
}

function writeBackup(bucket: MemoryBucket, id: string): void {
  bucket.write(
    LOCATION + keys.manifest(id),
    jsonBytes({
      schema: "kestrel-ops/backup@1",
      id,
      db: { bytes: 1, sha256: "00", integrity: "ok", rows: {} },
      versions: { "@michaelthielemann/kestrel": "7.0.0" },
    }),
    "put",
  );
  bucket.write(LOCATION + keys.blobs(id), new Uint8Array(), "put");
  bucket.write(LOCATION + keys.site(id), new Uint8Array(), "put");
  bucket.write(LOCATION + keys.verification(id, bucket.now()), jsonBytes({ ok: true }), "put");
}

describe("backup prune and the trails of finished runs", () => {
  it("removes the journal and lock trail of finished runs older than 90 days and names them, and keeps younger ones", async () => {
    const s = setup();
    try {
      s.writeRun("old-verify", { command: "backup verify", daysAgo: 120 });
      s.writeRun("old-status", { command: "backup prune", daysAgo: 91 });
      s.writeRun("young-verify", { command: "backup verify", daysAgo: 60 });
      expect(s.trail("old-verify").length).toBeGreaterThan(0);
      const dry = await s.prune(true);
      expect(dry.code).toBe(0);
      expect(dry.runs).toEqual(["old-status", "old-verify"]);
      expect(s.trail("old-verify").length).toBeGreaterThan(0);
      const real = await s.prune(false);
      expect(real.code).toBe(0);
      expect(real.runs).toEqual(["old-status", "old-verify"]);
      expect(s.trail("old-verify")).toEqual([]);
      expect(s.trail("old-status")).toEqual([]);
      expect(s.trail("young-verify").length).toBe(4);
    } finally {
      await s.h.dispose();
    }
  });

  it("never removes update runs, runs of another environment, the trail of a run that pins a backup, or one whose backup stays", async () => {
    const s = setup();
    try {
      const kept = backupId("prod", s.at(100), "manual", "0010");
      writeBackup(s.bucket, kept);
      s.writeRun("old-update", { command: "update deploy", daysAgo: 200 });
      s.writeRun("old-other-env", { command: "backup verify", env: "staging", daysAgo: 200 });
      s.writeRun("old-pinning", { command: "restore", daysAgo: 200 });
      s.bucket.write(LOCATION + keys.pin(kept, "old-pinning"), jsonBytes({ runId: "old-pinning" }), "put");
      s.writeRun("old-writer", { command: "backup create", daysAgo: 100, backupId: kept });
      s.writeRun("old-placer", { command: "restore", daysAgo: 200 });
      s.bucket.write(`${LOCATION}${keys.placement("prod", "20260101T000000Z", "old-placer")}`, jsonBytes({}), "put");
      expect((await s.prune(false)).runs).toEqual([]);
      for (const runId of ["old-update", "old-other-env", "old-pinning", "old-writer", "old-placer"])
        expect(s.trail(runId).length, runId).toBeGreaterThan(0);
    } finally {
      await s.h.dispose();
    }
  });

  it("removes the trail of a run once the backup it wrote is pruned in the same run", async () => {
    const s = setup({ maxAgeDays: 30 });
    try {
      const old = backupId("prod", s.at(100), "manual", "0011");
      const newest = backupId("prod", s.at(2), "manual", "0012");
      s.setNow(s.at(100));
      writeBackup(s.bucket, old);
      s.setNow(s.at(2));
      writeBackup(s.bucket, newest);
      s.setNow(PRESENT);
      s.writeRun("old-writer", { command: "backup create", daysAgo: 100, backupId: old });
      const result = await s.prune(false);
      expect(boundaryCast<string[]>(result.json.backups, "json")).toEqual([old]);
      expect(result.runs).toEqual(["old-writer"]);
      expect(s.trail("old-writer")).toEqual([]);
    } finally {
      await s.h.dispose();
    }
  });

  it("follows backups.retention.runDays, else maxAgeDays", async () => {
    const own = setup({ runDays: 10, maxAgeDays: 30 });
    try {
      own.writeRun("eleven-days", { command: "backup verify", daysAgo: 11 });
      expect((await own.prune(true)).runs).toEqual(["eleven-days"]);
    } finally {
      await own.h.dispose();
    }
    const aligned = setup({ maxAgeDays: 30 });
    try {
      aligned.writeRun("eleven-days", { command: "backup verify", daysAgo: 11 });
      aligned.writeRun("forty-days", { command: "backup verify", daysAgo: 40 });
      expect((await aligned.prune(true)).runs).toEqual(["forty-days"]);
    } finally {
      await aligned.h.dispose();
    }
  });

  it("treats a run without an end entry as ended once it is stale, and removes an old lock trail without a journal", async () => {
    const s = setup();
    try {
      s.writeRun("crashed", { command: "backup create", daysAgo: 120, finished: false });
      s.setNow(s.at(150));
      s.bucket.write(LOCATION + keys.lock("lock-only", s.at(150), "start"), jsonBytes({ runId: "lock-only" }), "put");
      s.setNow(PRESENT);
      const result = await s.prune(false);
      expect(result.runs).toEqual(["crashed", "lock-only"]);
      expect(s.trail("crashed")).toEqual([]);
      expect(s.trail("lock-only")).toEqual([]);
    } finally {
      await s.h.dispose();
    }
  });
});
