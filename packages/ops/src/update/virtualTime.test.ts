import { afterEach, describe, expect, it } from "vitest";
import { createUpdateHarness, passTime, useVirtualTime, type UpdateHarness } from "./harness.fixture.ts";
import { replicaLag } from "./replicaLag.ts";

useVirtualTime();

const harnesses: UpdateHarness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

async function running(syncWindowSeconds: number): Promise<UpdateHarness> {
  const h = createUpdateHarness({ update: { syncWindowSeconds } });
  harnesses.push(h);
  await h.target.start();
  return h;
}

const NEVER_PLACED = { generation: "20260102T100000Z", nonce: "n1" };
const WAITING = { wait: true, refuseSealed: false };

describe("the virtual time of the update tests", () => {
  it("moves on only with a wait, and takes none of its own", async () => {
    const ctx = await (await running(600)).context();
    const began = ctx.clock();
    const { cause } = await replicaLag(ctx, NEVER_PLACED, WAITING);
    expect(cause?.message).toContain("within 600 s (update.syncWindowSeconds)");
    expect(ctx.clock() - began).toBeGreaterThanOrEqual(600_000);
    expect(ctx.clock() - began).toBeLessThan(601_000);
  });

  it("names a loop that reads the clock without waiting, instead of standing still in it", async () => {
    const ctx = await (await running(1)).context();
    ctx.poll = { ...ctx.poll, sleep: async () => undefined };
    await expect(replicaLag(ctx, NEVER_PLACED, WAITING)).rejects.toThrow(
      "the clock was read more than 1000 times without a wait in between",
    );
    await passTime(1);
    expect(ctx.clock()).toBe(Date.now());
  });
});
