import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { loadConfig } from "../packages/core/src/load.ts";
import { compareWritten, type Written } from "../packages/ops/src/update/written.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import { bootCurrent, cli, copyFixture, exportSettled, PROJECT, readManifest, ROOT, trigger, type FixtureCopy, type FixtureManifest } from "./upgradeFixtureCopy.ts";

const BACKGROUND_WORK_MS = 2000;
const EVERY_FEW_MINUTES = /^\*(\/5)? \* \* \* \*$/;

async function composition(): Promise<{ instanceState: string[]; frequent: string[] }> {
  const { modules, triggers } = await loadConfig(join(PROJECT, "kestrel.config.ts"));
  const instanceState: string[] = [];
  for (const { use } of modules) {
    const exported = boundaryCast<Record<string, unknown>>(await import(join(ROOT, "packages", use.replace("@michaelthielemann/kestrel-", ""), "module.ts")), "host");
    for (const [name, value] of Object.entries(exported)) if (name.endsWith("_INSTANCE_STATE")) instanceState.push(...Object.keys(boundaryCast<Record<string, string>>(value, "host")));
  }
  return { instanceState, frequent: triggers.flatMap((t) => ("cron" in t && EVERY_FEW_MINUTES.test(t.cron) ? [t.pipeline] : [])) };
}

function stateOf(copy: FixtureCopy, to: string): string {
  const db = new DatabaseSync(copy.db);
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  copyFileSync(copy.db, to);
  return to;
}

async function startOnce(copy: FixtureCopy, manifest: FixtureManifest, frequent: readonly string[]): Promise<void> {
  const { kestrel } = await bootCurrent(copy, manifest);
  try {
    for (const pipeline of frequent) {
      const run = await kestrel.run(pipeline, { trigger, payload: {} });
      expect(run.status, `${pipeline}: ${JSON.stringify(run.result)}`).toBe(200);
    }
    await new Promise((done) => setTimeout(done, BACKGROUND_WORK_MS));
    await exportSettled(copy, []);
  } finally {
    await kestrel.stop();
  }
}

const changed = ({ content, bookkeeping }: Written): string[] => [...content, ...bookkeeping].sort();

describe.each(["6.0.1", "6.1.0"] as const)("a start of the reference instance on a database taken over from %s", (version) => {
  it("changes no table that no module of the composition names as instance state", async () => {
    const work = tempDir("kestrel-instance-state-");
    const copy = copyFixture(version, work);
    const manifest = readManifest(version);
    const { instanceState, frequent } = await composition();
    expect(frequent.length).toBeGreaterThan(0);
    const migrated = await cli(["migrate", "--root", PROJECT, "--db", copy.db, "--blobs-dir", copy.blobs, "--json"]);
    expect(migrated.code, migrated.errors).toBe(0);

    const cutover = stateOf(copy, join(work, "cutover.db"));
    await startOnce(copy, manifest, frequent);
    const first = stateOf(copy, join(work, "first.db"));
    const taken = changed(compareWritten(first, cutover, 0, instanceState));
    expect(taken).toContain("delivery_state");
    expect(taken.filter((table) => !instanceState.includes(table))).toEqual([]);

    await startOnce(copy, manifest, frequent);
    expect(compareWritten(stateOf(copy, join(work, "second.db")), first, 0, instanceState).content).toEqual([]);
  }, 60_000);
});
