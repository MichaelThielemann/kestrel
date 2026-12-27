import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness, type RunOutcome } from "./harness.fixture.ts";
import type { ObjectStore } from "./store.ts";
import { passTime, useVirtualTime } from "./update/harness.fixture.ts";
import { startsAfterNewest, STORE_CLOCKS, storeAhead } from "./update/scenario.fixture.ts";

useVirtualTime();

const harnesses: Harness[] = [];
afterEach(async () => {
  for (const h of harnesses.splice(0)) await h.dispose();
});

const run = (h: Harness, args: string[]): Promise<RunOutcome> =>
  h.run(args, { poll: { delayMs: 5, attempts: 200, sleep: passTime } });

async function changedSinceBackup(store: ObjectStore) {
  const h = createHarness({ store });
  harnesses.push(h);
  await h.app.start();
  await h.app.seed();
  const backup = await run(h, ["backup", "create", "--freeze", "--json"]);
  expect(backup.code, backup.stderr).toBe(0);
  await passTime(10_000);
  const between = new Date(Date.now()).toISOString();
  await passTime(10_000);
  h.app.run(`UPDATE pages SET "title" = 'Changed' WHERE "id" = 'home'`);
  await h.app.sync();
  const restore = (...source: string[]) =>
    run(h, ["restore", ...source, "--yes", "--answers", h.answers({ "access-changes": "accept" }), "--json"]);
  return { h, between, id: String(backup.json.id), restore };
}

function expectOneStartASecondLater(after: number[]): void {
  expect(after).toHaveLength(1);
  expect(after[0]).toBeGreaterThanOrEqual(1000);
  expect(after[0]).toBeLessThan(1500);
}

describe.each(STORE_CLOCKS)("the start after a restore, when the store's clock %s", (_what, ahead) => {
  it("waits until this machine and the store are a second past the name of the generation a backup was placed as", async () => {
    const { h, id, restore } = await changedSinceBackup(storeAhead(ahead));
    const after = startsAfterNewest({ target: h.app, store: h.store }, ahead);
    const restored = await restore("--backup", id);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ acknowledgement: "applied" });
    expectOneStartASecondLater(after);
  });

  it("waits as long for the generation a point in time was placed as", async () => {
    const { h, between, restore } = await changedSinceBackup(storeAhead(ahead));
    const after = startsAfterNewest({ target: h.app, store: h.store }, ahead);
    const restored = await restore("--at", between);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ acknowledgement: "applied" });
    expectOneStartASecondLater(after);
  });

  it("waits as long for the generation an interrupted restore placed, when the next one finds nothing to restore", async () => {
    const inner = storeAhead(ahead);
    let interrupt = true;
    const { h, id, restore } = await changedSinceBackup({
      ...inner,
      put: async (key, data, options) => {
        if (interrupt && key.endsWith("-promote-done.json")) {
          interrupt = false;
          throw new Error(`connection reset writing ${key}`);
        }
        return inner.put(key, data, options);
      },
    });
    const after = startsAfterNewest({ target: h.app, store: h.store }, ahead);
    const interrupted = await restore("--backup", id);
    expect(interrupted.stderr).toContain("the app stays stopped");
    expect(after).toEqual([]);
    const restored = await restore("--backup", id);
    expect(restored.code, restored.stderr).toBe(0);
    expect(restored.json).toMatchObject({ noop: true });
    expectOneStartASecondLater(after);
  });
});
