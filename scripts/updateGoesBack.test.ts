import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Kestrel } from "../packages/core/src/index.ts";
import { isErr } from "../packages/core/src/result.ts";
import { CONTENT } from "../packages/contracts/src/content.ts";
import { MemoryBucket, memoryStore } from "../packages/ops/src/memoryStore.ts";
import { blobstoreOf } from "../packages/ops/src/replica.ts";
import { CloudFoundryRun, type CommandOptions, type ReleaseInstance } from "../packages/ops/src/update/cloudFoundryRun.fixture.ts";
import { UPDATE_EXIT } from "../packages/ops/src/update/types.ts";
import { bootExample, emptyDisk, writeServer, type Beside } from "./exampleRelease.ts";
import { fixtureDir, trigger } from "./upgradeFixtureCopy.ts";

const SYNC_MS = 1000;

interface Hop {
  run: CloudFoundryRun;
  options: (beside?: Beside, timeoutSeconds?: number) => CommandOptions;
}

const hops: CloudFoundryRun[] = [];
afterEach(async () => {
  for (const run of hops.splice(0)) await run.dispose();
});

function deployed(run: CloudFoundryRun, beside: Beside, whileVerifying: (kestrel: Kestrel) => Promise<unknown>): ReleaseInstance {
  const file = join(run.root, "disk-of-the-new-release", "kestrel.db");
  let kestrel: Kestrel | null = null;
  let syncing: ReturnType<typeof setInterval> | undefined;
  return {
    file,
    async start() {
      emptyDisk(file);
      const started = await bootExample(file, blobstoreOf(run.store), { localStart: false, beside });
      kestrel = started;
      await started.start();
      await whileVerifying(started);
      syncing = setInterval(() => void started.run("replicate", { trigger, payload: {} }), SYNC_MS);
    },
    async stop() {
      clearInterval(syncing);
      const stopping = kestrel;
      kestrel = null;
      await stopping?.stop();
    },
  };
}

async function hop(beside: Beside = "nothing", whileVerifying: (kestrel: Kestrel) => Promise<unknown> = async () => undefined): Promise<Hop> {
  const store = memoryStore(new MemoryBucket("goes-back"));
  const run = await CloudFoundryRun.create(store, { version: "6.1.0", renders: false }, { fixture: fixtureDir("6.1.0"), instance: (release) => (release.version === "6.1.0" ? null : deployed(run, beside, whileVerifying)) });
  hops.push(run);
  run.addRelease({ version: "7.0.0", modules: true, ready: "not-ready" });
  writeServer(join(run.root, "releases", "7.0.0"));
  return {
    run,
    options: (local = beside, timeoutSeconds = 60) => ({
      releaseCheck: true,
      update: { syncWindowSeconds: 30, localBoot: { command: ["node", "server.mjs"], dir: ".", env: { DB: "{database}", BLOBS: "{blobs}", PORT: "{port}", BESIDE: local }, readyPath: "/ready", timeoutSeconds } },
    }),
  };
}

const saveNews = async (kestrel: Kestrel): Promise<void> => {
  const saved = await kestrel.contracts.get(CONTENT).create("news", { title: "Saved meanwhile", status: "draft" }, { locale: "de" });
  if (isErr(saved)) throw new Error(saved.error.message);
};

describe("a hop from 6.1.0 whose new release fails its readiness check", { timeout: 120_000 }, () => {
  it("goes back on its own when nobody saved, though the release filled tables of its own and the project names none of them", async () => {
    const { run, options } = await hop();
    const prepared = await run.update(["prepare"], { ...options(), json: false });
    expect(prepared.code).toBe(UPDATE_EXIT.done);
    expect(`${prepared.stdout}${prepared.stderr}`).toMatch(/the release was ready on the copy after \d+\.\d s, with everything it changes in the stored data at its first start/);
    const before = run.liveRows();
    const update = await run.update(["deploy"], options());
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.rolledBack);
    expect(update.json.message).toContain("; it discarded nothing but login sessions and delivery_");
    expect(update.json.message).toContain("delivery_state (");
    expect(run.current().version).toBe("6.1.0");
    expect(run.liveRows()).toEqual(before);
  });

  it("goes back on its own when the release converts stored content beside its running server", async () => {
    const { run, options } = await hop("converts");
    expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
    const update = await run.update(["deploy"], options());
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.rolledBack);
    expect(update.json.message).not.toContain("news");
    expect(JSON.stringify(run.liveRows().news)).not.toContain("converted");
  });

  it("is held when somebody saved, and names only the table of what was saved", async () => {
    const { run, options } = await hop("converts", saveNews);
    expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
    const update = await run.update(["deploy"], options());
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.refused);
    expect(update.json).toMatchObject({ state: "halted" });
    expect(update.json.message).toContain("but the new release wrote since its start: news (1 added); nothing was rolled back automatically");
    expect(run.current().version).toBe("7.0.0");
  });

  it.each([
    ["fails", "news/beside", "the text of an entry could not be converted", undefined],
    ["hangs", "news/beside", "update.localBoot.timeoutSeconds", 12],
  ] as const)("never starts the new release when its work on the copy %s, and says which module, why and what to do", async (what, module, cause, timeoutSeconds) => {
    const { run, options } = await hop("nothing");
    expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
    const update = await run.update(["deploy"], options(what, timeoutSeconds));
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.rolledBack);
    expect(update.json.message).toContain(module);
    expect(update.json.message).toContain(cause);
    expect(update.stderr).toContain("hint: ");
    expect(run.starts.map(({ version }) => version)).toEqual(["6.1.0", "6.1.0"]);
    const refused = await run.update(["prepare"], options(what, timeoutSeconds));
    expect(refused.code).toBe(UPDATE_EXIT.refused);
    expect(`${refused.stderr}${refused.stdout}`).toContain(cause);
  });
});
