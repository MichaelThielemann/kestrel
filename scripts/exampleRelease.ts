import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { z } from "zod";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { KestrelConfigInput } from "../packages/core/src/defineConfig.ts";
import {
  boot,
  consoleLogger,
  defineModule,
  definePipeline,
  localStartRequested,
  silentLogger,
  writeBootReport,
  type Kestrel,
  type ModuleDefinition,
  type PipelineDefinition,
} from "../packages/core/src/index.ts";
import { loadConfig, loadModules, loadPipelines } from "../packages/core/src/load.ts";
import { BLOBSTORE, type Blobstore } from "../packages/contracts/src/blobstore.ts";
import { EVENTS } from "../packages/contracts/src/events.ts";
import type { Migration } from "../packages/contracts/src/migrations.ts";
import { PERSISTENCE, type Persistence } from "../packages/contracts/src/persistence2.ts";
import type { KestrelError } from "../packages/core/src/errors.ts";
import { isErr, type Result } from "../packages/core/src/result.ts";
import { defineMigration } from "../packages/migrations-default/helpers.ts";
import { FAKE_SITE_ID } from "../packages/ops/src/fakeApp.fixture.ts";
import { bootedConfig, PROJECT, readManifest, trigger } from "./upgradeFixtureCopy.ts";

const PACKAGE = "@michaelthielemann/kestrel-";
const CONVERSION_MS = 300;
const NOTICES = "notices";

/** The event the release emits once it wrote its notices. */
export const CONVERTED_EVENT = "notices.converted";

/** What a module of the release does beside its running server: nothing, write a table of its own a moment after the start, or fail or never end while it does. */
export type Beside = "nothing" | "converts" | "fails" | "hangs";

const valueOf = <T>(result: Result<T, KestrelError>): T => {
  if (isErr(result)) throw new Error(result.error.message);
  return result.value;
};

async function writeNotice(db: Persistence): Promise<void> {
  valueOf(await db.ensureCollection(NOTICES, { text: "string" }));
  if (valueOf(await db.count(NOTICES, {})) === 0) valueOf(await db.createOne(NOTICES, { text: "converted" }));
}

const beside = (what: Beside): ModuleDefinition =>
  defineModule({
    name: "notices/beside",
    provides: [],
    requires: [PERSISTENCE, EVENTS],
    configSchema: z.object({}),
    emits: [CONVERTED_EVENT],
    async setup(_config, deps) {
      return { db: deps.get(PERSISTENCE), events: deps.get(EVENTS), work: Promise.resolve() };
    },
    attach(instance) {
      instance.work = new Promise((done, fail) => {
        setTimeout(() => {
          if (what === "hangs") return void setInterval(() => undefined, CONVERSION_MS);
          if (what === "fails") fail(new Error("the text of an entry could not be converted"));
          else
            void writeNotice(instance.db)
              .then(() => instance.events.emit(CONVERTED_EVENT, {}))
              .then(done, fail);
        }, CONVERSION_MS);
      });
      instance.work.catch(() => undefined);
    },
    settled: async (instance) => {
      await instance.work;
      return [NOTICES];
    },
  });

/** The content migration of a release that {@link ReleaseShape.migrates}. */
export const MOVES_THE_GALLERY = "2026-12-26-gallery";

/** The title and the path the migration {@link MOVES_THE_GALLERY} gives the page `gallery`. */
export const MOVED_GALLERY = { title: "Moved pictures", slug: "moved-pictures" };

const movesTheGallery = (keepsAddress: boolean): Migration => {
  const { title } = MOVED_GALLERY;
  return defineMigration({
    id: MOVES_THE_GALLERY,
    collection: "pages",
    up: ({ document }) => (document.slug === "gallery" ? (keepsAddress ? { title } : MOVED_GALLERY) : {}),
  });
};

/** The pipeline of a release that {@link ReleaseShape.migrates}: its host runs it once after the start with the build of the release, so that every page is rendered again. */
export const CHECK_BUILD = "checkBuild";

/** The pipelines of the reference instance that listen to `migrations.applied`, by name. */
export const AFTER_MIGRATIONS = [
  "rebuildIndexesAfterMigrations",
  "rebuildLinksAfterMigrations",
  "rebuildPathsAfterMigrations",
];

/** The pipeline of a release that {@link ReleaseShape.migrates} that listens to {@link CONVERTED_EVENT}. */
export const AFTER_CONVERSION = "noteConversion";

/** What a test adds to the reference instance. */
export interface Added {
  modules: Record<string, ModuleDefinition>;
  pipelines: PipelineDefinition[];
  triggers: NonNullable<KestrelConfigInput["triggers"]>;
}

/** In what the release differs from the reference instance. */
export interface ReleaseShape {
  beside?: Beside;
  /** Stores its events with `events-queue`, where the reference instance keeps them in memory. */
  queue?: boolean;
  /** Brings the content migration {@link MOVES_THE_GALLERY} and the pipelines {@link CHECK_BUILD} and {@link AFTER_CONVERSION}. */
  migrates?: boolean;
  /** The migration changes only the title of the page, so that no address moves and no redirect is written. */
  keepsAddress?: boolean;
}

/** Boots the reference instance of this release, with the options the 6.1.0 fixture booted with, on the database `file` and the store `blobs` or the directory of that name. */
export async function bootExample(
  file: string,
  blobs: Blobstore | string,
  options: ReleaseShape & { localStart: boolean; added?: Added },
): Promise<Kestrel> {
  const manifest = readManifest("6.1.0");
  const input = await loadConfig(join(PROJECT, "kestrel.config.ts"));
  const own: Record<string, ModuleDefinition> = {};
  if (typeof blobs !== "string")
    own[`${PACKAGE}blobstore-filesystem`] = defineModule({
      name: "blobstore/store",
      provides: [BLOBSTORE],
      requires: [],
      configSchema: z.object({}),
      setup: async () => blobs,
    });
  const { modules: more = {}, pipelines = [], triggers = [] } = options.added ?? {};
  const { beside: work = "nothing" } = options;
  const added: Record<string, ModuleDefinition> = { ...more, ...(work === "nothing" ? {} : { beside: beside(work) }) };
  const places: Record<string, (config: Record<string, unknown>) => Record<string, unknown>> = {
    "blobstore-filesystem": (config) => (typeof blobs === "string" ? { ...config, root: blobs } : {}),
    "persistence-sqlite": (config) => ({ ...config, file }),
    "replication-sqlite": (config) => ({ ...config, file, siteId: FAKE_SITE_ID }),
    "images-default": (config) => ({ ...config, sizes: manifest.config.images.sizes }),
    "delivery-static": (config) => (options.migrates === true ? { ...config, movedFilesSeconds: 0 } : config),
    "migrations-default": (config) =>
      options.migrates === true
        ? {
            ...config,
            migrations: [
              ...boundaryCast<Migration[]>(config.migrations, "host"),
              movesTheGallery(options.keepsAddress === true),
            ],
          }
        : config,
  };
  const modules = input.modules.map((entry) => {
    if (options.queue === true && entry.use === `${PACKAGE}events-direct`)
      return { use: `${PACKAGE}events-queue`, config: {} };
    const config = bootedConfig(manifest, entry.use, entry.config);
    return { ...entry, config: places[entry.use.replace(PACKAGE, "")]?.(config) ?? config };
  });
  const config: KestrelConfigInput = {
    ...input,
    http: { ...boundaryCast<Record<string, unknown>>(input.http ?? {}, "host"), port: 0, host: "127.0.0.1" },
    modules: [...modules, ...Object.keys(added).map((use) => ({ use, config: {} }))],
    triggers: [
      ...(input.triggers ?? []),
      ...(options.migrates === true ? [{ event: CONVERTED_EVENT, pipeline: AFTER_CONVERSION }] : []),
      ...triggers,
    ],
  };
  const checkBuild = definePipeline({
    name: CHECK_BUILD,
    steps: ["replication.checkRestored", "delivery.checkBuild", "delivery.requestIndexes"],
  });
  const noteConversion = definePipeline({ name: AFTER_CONVERSION, steps: ["migrations.list"] });
  const loaded = { ...(await loadModules(PROJECT, { ...config, modules })), ...own, ...added };
  return boot({
    config,
    modules: loaded,
    pipelines: [
      ...(await loadPipelines(PROJECT, "pipelines")),
      ...(options.migrates === true ? [checkBuild, noteConversion] : []),
      ...pipelines,
    ],
    root: PROJECT,
    localStart: options.localStart,
    logger: options.localStart ? consoleLogger : silentLogger,
  });
}

/** Renders the pages `ids` into the store of `kestrel`, as a release does at its start whose output differs from that of the one before. */
export async function renderPages(kestrel: Kestrel, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const { status, result } = await kestrel.run("publishPage", { trigger, payload: { id } });
    if (status !== 200) throw new Error(JSON.stringify(result));
  }
}

/** Writes the server of the release into `dir`: it boots {@link bootExample} on `DB` and `BLOBS`, writes its boot report, renders the pages `RENDER` names and answers `/ready` on `PORT`. */
export function writeServer(dir: string): void {
  writeFileSync(
    join(dir, "server.mjs"),
    `import { serve } from ${JSON.stringify(pathToFileURL(fileURLToPath(import.meta.url)).href)};\nawait serve();\n`,
  );
}

/** The program of {@link writeServer}. */
export async function serve(): Promise<void> {
  const {
    DB = "",
    BLOBS = "",
    PORT = "0",
    BESIDE = "nothing",
    QUEUE = "",
    MIGRATES = "",
    KEEPS_ADDRESS = "",
    RENDER = "",
  } = process.env;
  const kestrel = await bootExample(DB, BLOBS, {
    localStart: localStartRequested(),
    beside: boundaryCast<Beside>(BESIDE, "host"),
    queue: QUEUE === "yes",
    migrates: MIGRATES === "yes",
    keepsAddress: KEEPS_ADDRESS === "yes",
  });
  writeBootReport(kestrel);
  await kestrel.start();
  await renderPages(
    kestrel,
    RENDER.split(" ").filter((id) => id !== ""),
  );
  createServer((request, response) => {
    response.statusCode = request.url === "/ready" ? 200 : 404;
    response.end();
  }).listen(Number(PORT), "127.0.0.1");
  process.once("SIGTERM", () => void kestrel.stop().then(() => process.exit(0)));
}

/** An empty directory for the disk of an instance that starts on `file`. */
export function emptyDisk(file: string): void {
  rmSync(dirname(file), { recursive: true, force: true });
  mkdirSync(dirname(file), { recursive: true });
}
