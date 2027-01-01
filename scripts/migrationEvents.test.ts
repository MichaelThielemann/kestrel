import { afterEach, describe, expect, it, vi } from "vitest";
import type { Kestrel, RunStartEvent } from "../packages/core/src/index.ts";
import type { CloudFoundryRun, CommandRun } from "../packages/ops/src/update/cloudFoundryRun.fixture.ts";
import { UPDATE_EXIT } from "../packages/ops/src/update/types.ts";
import { CHECK_BUILD, MOVED_GALLERY } from "./exampleRelease.ts";
import { promotedDatabase, startHop } from "./updateHop.ts";
import { query, trigger } from "./upgradeFixtureCopy.ts";

const LISTENERS = ["rebuildIndexesAfterMigrations", "rebuildLinksAfterMigrations", "rebuildPathsAfterMigrations"];
const RUNS_OUT = 60_000;

const runs: CloudFoundryRun[] = [];
afterEach(async () => {
  for (const run of runs.splice(0)) await run.dispose();
});

interface Updated {
  run: CloudFoundryRun;
  prepared: CommandRun;
  update: CommandRun;
  delivered: () => string[];
}

async function updated(queue: boolean): Promise<Updated> {
  const seen: RunStartEvent[] = [];
  const { run, options } = await startHop({
    queue,
    migrates: true,
    ready: "ready",
    booted: (kestrel) => void kestrel.observe({ runStart: (started) => void seen.push(started) }),
    whileVerifying: async (kestrel: Kestrel) => {
      const checked = await kestrel.run(CHECK_BUILD, { trigger, payload: { build: "7.0.0" } });
      if (checked.status !== 200) throw new Error(JSON.stringify(checked.result));
    },
  });
  runs.push(run);
  const prepared = await run.update(["prepare"], options());
  const update = await run.update(["deploy"], options());
  expect(prepared.code, prepared.stderr).toBe(UPDATE_EXIT.done);
  expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.done);
  return {
    run,
    prepared,
    update,
    delivered: () =>
      seen
        .filter((started) => started.trigger.kind === "event" && started.trigger.name === "migrations.applied")
        .map(({ pipeline }) => pipeline)
        .sort(),
  };
}

async function page(run: CloudFoundryRun, path: string): Promise<string> {
  const file = await run.store.get(`site/${path}/index.html`);
  return file === null ? "" : Buffer.from(file).toString();
}

const renderedAgain = (run: CloudFoundryRun): Promise<void> =>
  vi.waitFor(
    async () => {
      expect(await page(run, MOVED_GALLERY.slug)).toContain(MOVED_GALLERY.title);
      expect(await page(run, "gallery")).not.toContain("Galerie");
    },
    { timeout: RUNS_OUT, interval: 100 },
  );

describe("a content migration that an update applies to the copy", { timeout: 180_000 }, () => {
  it("has its event delivered exactly once by the new release and never by the start on the copy, when the release stores events", async () => {
    const { run, prepared, update, delivered } = await updated(true);
    const queued = query(await promotedDatabase(run), `SELECT "name", "attempts", "state" FROM events_queue`);
    expect(queued).toEqual([{ name: "migrations.applied", attempts: 0, state: "pending" }]);
    await vi.waitFor(() => expect(delivered()).toEqual(LISTENERS), { timeout: RUNS_OUT, interval: 100 });
    await renderedAgain(run);
    expect(delivered()).toEqual(LISTENERS);
    for (const { stderr } of [prepared, update]) expect(stderr).not.toMatch(/the start (on the copy|that applied)/);
  });

  it("has the pages it changed rendered again by the new release, and the run names the event nobody gets, when the release keeps events in memory", async () => {
    const { run, prepared, update, delivered } = await updated(false);
    await renderedAgain(run);
    expect(delivered()).toEqual([]);
    for (const { stderr } of [prepared, update]) {
      expect(stderr).toContain(
        "the start on the copy raised migrations.applied for the content migrations 2026-12-26-gallery, and no pipeline gets it",
      );
      expect(stderr).toContain("after the update, run once by hand what listens to migrations.applied");
      expect(stderr).not.toContain("the start that applied the content migrations also changed");
    }
  });
});
