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
  if (replicaMaxAgeHours !== undefined) h.editEnvironments((file) => Reflect.set(Object(file.environments.prod?.app), "replicaMaxAgeHours", replicaMaxAgeHours));
  return {
    h,
    bucket,
    shift: (ms) => {
      offset += ms;
    },
    backup: (...extra) => h.run(["backup", "create", "--kind", "scheduled", "--json", ...extra], { clock }),
  };
}

const probeKeys = (bucket: MemoryBucket): string[] => bucket.writes.map((w) => w.key).filter((key) => key.includes("/probes/") || key.includes("/.kestrel-clock/"));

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
    const journal = [...s.bucket.objects.keys()].filter((key) => key.includes("-run-done-done.json") || key.includes("-run-failed-failed.json"));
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
