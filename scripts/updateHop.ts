import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Kestrel } from "../packages/core/src/index.ts";
import { MemoryBucket, memoryStore } from "../packages/ops/src/memoryStore.ts";
import { blobstoreOf, listGenerations, markerKey } from "../packages/ops/src/replica.ts";
import {
  CloudFoundryRun,
  RUN_PREFIXES,
  type CommandOptions,
  type ReleaseInstance,
} from "../packages/ops/src/update/cloudFoundryRun.fixture.ts";
import {
  bootExample,
  emptyDisk,
  MOVES_THE_GALLERY,
  writeServer,
  type Beside,
  type ReleaseShape,
} from "./exampleRelease.ts";
import { fixtureDir, trigger } from "./upgradeFixtureCopy.ts";

const SYNC_MS = 1000;

/** An update of the data of 6.1.0 to this release, whose reference instance the update starts on a copy and as the deployed app. */
export interface Hop {
  run: CloudFoundryRun;
  /** The options of a command, by default with the release that is deployed; `beside`, the time limit and the pages to render vary the start on the copy alone. */
  options: (beside?: Beside, timeoutSeconds?: number, render?: readonly string[]) => CommandOptions;
}

/** What a hop does beside the update. */
export interface HopOptions extends ReleaseShape {
  /** Runs once the deployed release started, before the update verifies it. */
  whileVerifying?: (kestrel: Kestrel) => Promise<unknown>;
  /** What the deployed release answers on its readiness path, by default `not-ready`. */
  ready?: "ready" | "not-ready";
  /** Is given the deployed release right before its `start()`. */
  booted?: (kestrel: Kestrel) => void;
}

function deployed(
  run: CloudFoundryRun,
  { whileVerifying, booted, beside, queue, migrates, keepsAddress }: HopOptions,
): ReleaseInstance {
  const file = join(run.root, "disk-of-the-new-release", "kestrel.db");
  let kestrel: Kestrel | null = null;
  let syncing: ReturnType<typeof setInterval> | undefined;
  return {
    file,
    async start() {
      emptyDisk(file);
      const started = await bootExample(file, blobstoreOf(run.store), {
        localStart: false,
        beside: beside ?? "nothing",
        queue: queue === true,
        migrates: migrates === true,
        keepsAddress: keepsAddress === true,
      });
      kestrel = started;
      booted?.(started);
      await started.start();
      await whileVerifying?.(started);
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

/** Prepares a {@link Hop}. The caller disposes of its run. */
export async function startHop(shape: HopOptions = {}): Promise<Hop> {
  const store = memoryStore(new MemoryBucket("goes-back"));
  const run = await CloudFoundryRun.create(
    store,
    { version: "6.1.0", renders: false },
    {
      fixture: fixtureDir("6.1.0"),
      instance: (release) => (release.version === "6.1.0" ? null : deployed(run, shape)),
    },
  );
  run.addRelease({ version: "7.0.0", modules: true, ready: shape.ready ?? "not-ready" });
  writeServer(join(run.root, "releases", "7.0.0"));
  const given = {
    QUEUE: shape.queue === true ? "yes" : "",
    MIGRATES: shape.migrates === true ? "yes" : "",
    KEEPS_ADDRESS: shape.keepsAddress === true ? "yes" : "",
  };
  return {
    run,
    options: (local = shape.beside ?? "nothing", timeoutSeconds = 60, render = []) => ({
      releaseCheck: true,
      ...(shape.migrates === true ? { host: { contentMigrations: [MOVES_THE_GALLERY] } } : {}),
      update: {
        syncWindowSeconds: 30,
        localBoot: {
          command: ["node", "server.mjs"],
          dir: ".",
          env: {
            DB: "{database}",
            BLOBS: "{blobs}",
            PORT: "{port}",
            BESIDE: local,
            RENDER: render.join(" "),
            ...given,
          },
          readyPath: "/ready",
          timeoutSeconds,
        },
      },
    }),
  };
}

/** Writes the snapshot the update promoted into a file and returns its path. */
export async function promotedDatabase(run: CloudFoundryRun): Promise<string> {
  for (const { name } of await listGenerations(run.store, RUN_PREFIXES.replica)) {
    const origin = await run.store.get(markerKey(RUN_PREFIXES.replica, name, "origin"));
    const snapshot = (await run.store.list(`${RUN_PREFIXES.replica}gen/${name}/`)).find(({ key }) =>
      key.endsWith(".db"),
    );
    if (origin === null || snapshot === undefined || !Buffer.from(origin).toString().includes('"upgrade"')) continue;
    writeFileSync(join(run.root, "promoted.db"), (await run.store.get(snapshot.key)) ?? "");
    return join(run.root, "promoted.db");
  }
  throw new Error("no generation was promoted");
}
