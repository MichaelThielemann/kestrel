import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness, type RunOutcome } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";

const HOUR = 60 * 60 * 1000;

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

interface Scene {
  h: Harness;
  bucket: MemoryBucket;
  shift(ms: number): void;
  backup(...extra: string[]): Promise<RunOutcome>;
}

async function scene(replicaMaxAgeHours?: number): Promise<Scene> {
  let offset = 0;
  const clock = (): number => Date.now() + offset;
  const bucket = new MemoryBucket("stale-replica", { clock });
  const h = createHarness({ store: memoryStore(bucket) });
  harnesses.push(h);
  await h.app.start();
  await h.app.seed();
  await h.app.sync();
  if (replicaMaxAgeHours !== undefined)
    h.editEnvironments((file) =>
      Reflect.set(Object(file.environments.prod?.app), "replicaMaxAgeHours", replicaMaxAgeHours),
    );
  return {
    h,
    bucket,
    shift: (ms) => {
      offset += ms;
    },
    backup: (...extra) => h.run(["backup", "create", "--kind", "scheduled", "--json", ...extra], { clock }),
  };
}

const causesOf = (text: string): string[] => text.split("\n").filter((line) => line.startsWith("  "));

const probeKeys = (bucket: MemoryBucket): string[] =>
  bucket.writes.map((w) => w.key).filter((key) => key.includes("/probes/") || key.includes("/.kestrel-clock/"));

describe("backup create of a running app whose replica is stale", () => {
  it("writes and verifies the backup, then fails with exit 1 and ok false when app.replicaMaxAgeHours is set", async () => {
    const s = await scene(12);
    s.shift(13 * HOUR);
    const created = await s.backup();
    expect(created.code).toBe(1);
    expect(created.json.ok).toBe(false);
    expect(created.json.verification).toMatchObject({ ok: true });
    const replica = boundaryCast<Record<string, unknown>>(created.json.replica, "json");
    expect(typeof replica.generation).toBe("string");
    expect(typeof replica.lastFrameAt).toBe("number");
    expect(Number(Reflect.get(Object(created.json.replica), "ageMs"))).toBeGreaterThan(12 * HOUR);
    expect(created.stderr).toContain("over app.replicaMaxAgeHours (12)");

    const listed = await s.h.run(["backup", "list", "--json"]);
    expect(listed.json.backups).toContainEqual(expect.objectContaining({ id: created.json.id, verified: true }));
    const journal = [...s.bucket.objects.keys()].filter(
      (key) => key.includes("-run-done-done.json") || key.includes("-run-failed-failed.json"),
    );
    expect(journal.some((key) => key.includes("-run-done-done.json"))).toBe(true);
    expect(journal.some((key) => key.includes("-run-failed-failed.json"))).toBe(false);
  });

  it("warns and ends with exit 0 without app.replicaMaxAgeHours, naming the field and the default", async () => {
    const s = await scene();
    s.shift(30 * HOUR);
    const created = await s.backup();
    expect(created.code).toBe(0);
    expect(created.json.ok).toBe(true);
    expect(created.stderr).toContain("app.replicaMaxAgeHours (26 for");
    expect(Number(Reflect.get(Object(created.json.replica), "ageMs"))).toBeGreaterThan(29 * HOUR);
  });

  it("ends with exit 0 for a fresh replica, a replica stamped after the clock and a stopped app, and the replica field is absent for the last", async () => {
    const fresh = await scene(12);
    const ok = await fresh.backup();
    expect(ok.code).toBe(0);
    expect(ok.stderr).toBe("");
    expect(typeof Reflect.get(Object(ok.json.replica), "ageMs")).toBe("number");

    const ahead = await scene(1);
    ahead.shift(-2 * 24 * HOUR);
    expect((await ahead.backup()).code).toBe(0);

    const stopped = await scene(1);
    await stopped.h.app.stop();
    stopped.shift(5 * 24 * HOUR);
    const frozen = await stopped.backup();
    expect(frozen.code).toBe(0);
    expect(frozen.json.replica).toBeUndefined();
  });

  it("names the generation with the time it was last written, then every sign in the server's status with its cause and what it means for the content", async () => {
    const s = await scene(12);
    s.shift(13 * HOUR);
    const created = await s.backup();
    const replica = boundaryCast<{ generation: string; lastFrameAt: number }>(created.json.replica, "json");
    expect(created.stderr).toContain(
      `the newest replica generation ${replica.generation} is 13 h old (last written at ${new Date(replica.lastFrameAt).toISOString()}), over app.replicaMaxAgeHours (12) while the app runs`,
    );
    expect(created.stderr).toContain(
      "the server's own status tells the cause (replication.readStatus, the health route, the system page of an admin):",
    );
    const [standing, paused, untaken, unshown, setting] = causesOf(created.stderr);
    expect(standing).toMatch(
      /note sync-behind, lastSyncAt old or null also without a note, or no answer from the server: the sync stands still, and a start on an empty disk loses what was written since/,
    );
    expect(paused).toMatch(
      /note write-back-failed, also beside sync-behind: snapshots pause.*complete only up to the time the note names, .*a start on an empty disk loses the rest.*free space/,
    );
    expect(untaken).toMatch(
      /note snapshot-failed: the store does not take the snapshot, and the replica is complete as long as lastSyncAt goes on; do what the note names/,
    );
    expect(setting).toMatch(
      /lastSyncAt a few minutes old and none of these notes: the app's snapshotSeconds is above 12 h, or app\.replicaPrefix \(database\/\) is not the prefix the app writes to; only then raise app\.replicaMaxAgeHours or correct app\.replicaPrefix/,
    );
    expect(unshown).toMatch(
      /note lock-lost, which hides these three, or a server before 7\.0, which shows them without these codes, if at all: lastSyncAt and the log of the app tell/,
    );
    expect(created.stderr).not.toContain("nothing is lost");
    expect(created.stderr).not.toContain("has stopped");
  });

  it("advises to raise the limit only where the sync is known to run", async () => {
    const s = await scene(12);
    s.shift(13 * HOUR);
    const advice = (await s.backup()).stderr
      .split("\n")
      .filter((line) => line.includes("raise app.replicaMaxAgeHours"));
    expect(advice).toHaveLength(1);
    expect(advice[0]).toMatch(/^ {2}lastSyncAt a few minutes old/);
  });

  it("describes a stale replica in status as backup create does", async () => {
    const s = await scene();
    s.shift(30 * HOUR);
    const clock = (): number => Date.now() + 30 * HOUR;
    const [created, checked] = [await s.backup(), await s.h.run(["status"], { clock })];
    expect(causesOf(created.stderr)).toHaveLength(6);
    expect(causesOf(checked.stderr)).toEqual(causesOf(created.stderr));
    expect(checked.stderr).not.toContain("stopped");
  });

  it("does not write a probe into the app's store to measure the age", async () => {
    const s = await scene(12);
    s.shift(13 * HOUR);
    await s.backup();
    expect(probeKeys(s.bucket)).toEqual([]);
  });

  it("is not changed for a frozen backup, which stops the app", async () => {
    const s = await scene(1);
    s.shift(5 * HOUR);
    const created = await s.backup("--freeze", "--yes");
    expect(created.code).toBe(0);
    expect(created.json.replica).toBeUndefined();
  });
});
