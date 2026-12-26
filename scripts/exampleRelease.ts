import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { z } from "zod";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { KestrelConfigInput } from "../packages/core/src/defineConfig.ts";
import { boot, consoleLogger, defineModule, localStartRequested, silentLogger, writeBootReport, type Kestrel, type ModuleDefinition } from "../packages/core/src/index.ts";
import { loadConfig, loadModules, loadPipelines } from "../packages/core/src/load.ts";
import { BLOBSTORE, type Blobstore } from "../packages/contracts/src/blobstore.ts";
import { PERSISTENCE } from "../packages/contracts/src/persistence2.ts";
import { FAKE_SITE_ID } from "../packages/ops/src/fakeApp.fixture.ts";
import { bootedConfig, PROJECT, readManifest } from "./upgradeFixtureCopy.ts";

const PACKAGE = "@michaelthielemann/kestrel-";
const CONVERSION_MS = 300;

/** What the release does with the stored news beside its running server: nothing, blank their texts a moment after the start, or fail or never end while it does. */
export type Beside = "nothing" | "converts" | "fails" | "hangs";

const beside = (what: Beside): ModuleDefinition =>
  defineModule({
    name: "news/beside",
    provides: [],
    requires: [PERSISTENCE],
    configSchema: z.object({}),
    async setup(_config, deps) {
      return { db: deps.get(PERSISTENCE), work: Promise.resolve() };
    },
    attach(instance) {
      instance.work = new Promise((done, fail) => {
        setTimeout(() => {
          if (what === "hangs") return void setInterval(() => undefined, CONVERSION_MS);
          if (what === "fails") fail(new Error("the text of an entry could not be converted"));
          else void instance.db.updateMany("news", { body__de: { ne: "converted" } }, { body__de: "converted" }).then(() => done());
        }, CONVERSION_MS);
      });
      instance.work.catch(() => undefined);
    },
    settled: (instance) => instance.work,
  });

/** Boots the reference instance of this release, with the options the 6.1.0 fixture booted with, on the database `file` and the store `blobs` or the directory of that name. */
export async function bootExample(file: string, blobs: Blobstore | string, options: { localStart: boolean; beside: Beside; port?: number }): Promise<Kestrel> {
  const manifest = readManifest("6.1.0");
  const input = await loadConfig(join(PROJECT, "kestrel.config.ts"));
  const own: Record<string, ModuleDefinition> = {};
  if (typeof blobs !== "string") own[`${PACKAGE}blobstore-filesystem`] = defineModule({ name: "blobstore/store", provides: [BLOBSTORE], requires: [], configSchema: z.object({}), setup: async () => blobs });
  if (options.beside !== "nothing") own.beside = beside(options.beside);
  const places: Record<string, (config: Record<string, unknown>) => Record<string, unknown>> = {
    "blobstore-filesystem": (config) => (typeof blobs === "string" ? { ...config, root: blobs } : {}),
    "persistence-sqlite": (config) => ({ ...config, file }),
    "replication-sqlite": (config) => ({ ...config, file, siteId: FAKE_SITE_ID }),
    "images-default": (config) => ({ ...config, sizes: manifest.config.images.sizes }),
  };
  const modules = input.modules.map((entry) => {
    const config = bootedConfig(manifest, entry.use, entry.config);
    return { ...entry, config: places[entry.use.replace(PACKAGE, "")]?.(config) ?? config };
  });
  const config: KestrelConfigInput = {
    ...input,
    http: { ...boundaryCast<Record<string, unknown>>(input.http ?? {}, "host"), port: 0, host: "127.0.0.1" },
    modules: [...modules, ...(own.beside === undefined ? [] : [{ use: "beside", config: {} }])],
  };
  const loaded = { ...(await loadModules(PROJECT, { ...config, modules })), ...own };
  return boot({ config, modules: loaded, pipelines: await loadPipelines(PROJECT, "pipelines"), root: PROJECT, localStart: options.localStart, logger: options.localStart ? consoleLogger : silentLogger });
}

/** Writes the server of the release into `dir`: it boots {@link bootExample} on `DB` and `BLOBS`, writes its boot report and answers `/ready` on `PORT`. */
export function writeServer(dir: string): void {
  writeFileSync(join(dir, "server.mjs"), `import { serve } from ${JSON.stringify(pathToFileURL(fileURLToPath(import.meta.url)).href)};\nawait serve();\n`);
}

/** The program of {@link writeServer}. */
export async function serve(): Promise<void> {
  const { DB = "", BLOBS = "", PORT = "0", BESIDE = "nothing" } = process.env;
  const kestrel = await bootExample(DB, BLOBS, { localStart: localStartRequested(), beside: boundaryCast<Beside>(BESIDE, "host") });
  writeBootReport(kestrel);
  await kestrel.start();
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
