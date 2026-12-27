import { afterEach, describe, expect, it } from "vitest";
import { PREFIXES } from "../harness.fixture.ts";
import { listGenerations } from "../replica.ts";
import { createUpdateHarness, type UpdateHarness } from "./harness.fixture.ts";
import { waitForSeal } from "./seal.ts";

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

async function seeded(runtime: string, sealDelayMs: number, kestrelVersion?: string | null): Promise<UpdateHarness> {
  const h = createUpdateHarness({
    from: { runtime, ...(kestrelVersion === undefined ? {} : { kestrelVersion }) },
    update: { sealTimeoutSeconds: 5 },
  });
  harnesses.push(h);
  await h.target.start();
  await h.target.app?.seed();
  h.target.sealDelayMs = sealDelayMs;
  return h;
}

describe("waiting for the seal after a stop", () => {
  it("waits for a seal the instance writes after the platform already reports stopped", async () => {
    const h = await seeded("6.0.0", 300);
    const { stoppedAt } = await h.target.stop();
    expect((await h.target.status()).state).toBe("stopped");
    const seal = await waitForSeal(await h.context(), stoppedAt);
    expect(seal.state).toBe("sealed");
    expect(seal.seal?.segments).toBeGreaterThanOrEqual(0);
  });

  it("reads the Kestrel version of the seal when neither the run nor the target names a runtime", async () => {
    const h = await seeded("6.0.0", 300, "6.2.0");
    h.target.reported = {};
    const { stoppedAt } = await h.target.stop();
    const seal = await waitForSeal(await h.context(), stoppedAt);
    expect(seal.state).toBe("sealed");
    expect(seal.seal?.kestrelVersion).toBe("6.2.0");
    expect(seal.runtime).toBeNull();
  });

  it("keeps the runtime version the run names over the Kestrel version of the seal", async () => {
    const h = await seeded("6.0.0", 0, "6.2.0");
    const { stoppedAt } = await h.target.stop();
    const seal = await waitForSeal(await h.context(), stoppedAt, {
      "@michaelthielemann/kestrel-replication-sqlite": "6.0.1",
    });
    expect(seal.seal?.kestrelVersion).toBe("6.2.0");
    expect(seal.runtime).toBe("6.0.1");
  });

  it("reports an unknown runtime for a seal that names no Kestrel version when neither the run nor the target names one", async () => {
    const h = await seeded("6.0.0", 0, null);
    h.target.reported = {};
    const { stoppedAt } = await h.target.stop();
    const seal = await waitForSeal(await h.context(), stoppedAt);
    expect(seal.state).toBe("sealed");
    expect(seal.seal).not.toHaveProperty("kestrelVersion");
    expect(seal.runtime).toBeNull();
  });

  it("reports a stop without teardown as unsealed once the timeout has passed", async () => {
    const h = await seeded("6.0.0", 0);
    h.target.kill();
    const before = Date.now();
    const seal = await waitForSeal(await h.context(), before - 4_000);
    expect(seal.state).toBe("unsealed");
    expect(Date.now() - before).toBeLessThan(4_000);
  });

  it("waits past a seal that was there before the stop for the one a late teardown writes", async () => {
    const h = await seeded("6.0.0", 0);
    await h.target.stop();
    const earlier = (await listGenerations(h.store, PREFIXES.replica)).at(-1)?.name ?? "";
    h.target.release.syncs = 0;
    await h.target.start();
    h.target.app?.run("INSERT INTO pages VALUES ('news', 'News', 'saved after the start')");
    h.target.sealDelayMs = 300;
    const { stoppedAt } = await h.target.stop();
    const seal = await waitForSeal(await h.context(), stoppedAt, null, [earlier]);
    expect(seal.state).toBe("sealed");
    expect(seal.generation > earlier).toBe(true);
  });

  it("reports a stop as unsealed once the timeout has passed when only a seal from before it shows, and keeps what that seal names", async () => {
    const h = await seeded("6.0.0", 0, "6.2.0");
    await h.target.stop();
    const earlier = (await listGenerations(h.store, PREFIXES.replica)).at(-1)?.name ?? "";
    const before = Date.now();
    const seal = await waitForSeal(await h.context(), before - 4_000, null, [earlier]);
    expect(seal).toMatchObject({ state: "unsealed", generation: earlier, seal: { kestrelVersion: "6.2.0" } });
    expect(Date.now() - before).toBeGreaterThanOrEqual(900);
    expect(Date.now() - before).toBeLessThan(4_000);
  });

  it("reads no package list, neither the target's nor the checkout's: a runtime only the run names counts", async () => {
    const h = await seeded("6.0.0", 0, null);
    h.target.reported = {
      "@michaelthielemann/kestrel": "5.8.1",
      "@michaelthielemann/kestrel-replication-sqlite": "5.8.1",
    };
    const { stoppedAt } = await h.target.stop();
    const ctx = await h.context();
    ctx.release = {
      ...ctx.release,
      versions: { "@michaelthielemann/kestrel": "5.8.1", "@michaelthielemann/kestrel-replication-sqlite": "5.8.1" },
    };
    let described = 0;
    ctx.target.describe = async () => {
      described += 1;
      return { kind: "fake-update", packages: h.target.reported ?? {} };
    };
    const seal = await waitForSeal(ctx, stoppedAt);
    expect(seal.state).toBe("sealed");
    expect(seal.runtime).toBeNull();
    expect(described).toBe(0);
  });
});
