import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { boot, consoleLogger, loadConfig, loadModules, loadPipelines } from "../packages/core/src/index.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { KestrelConfigInput } from "../packages/core/src/defineConfig.ts";
import { generateOpenApi } from "../packages/openapi/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "examples", "minimal");

function option(name: string): string {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (value === undefined) throw new Error(`missing --${name}`);
  return value;
}

const port = Number(option("port"));
const dataDir = option("data");
const openapiFile = option("openapi");

const ATTACK_LIMIT = { limit: 1_000_000, windowSeconds: 60 };

const loaded = await loadConfig(join(root, "kestrel.config.ts"));
const config: KestrelConfigInput = {
  ...loaded,
  stepLog: "errors",
  http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port, host: "127.0.0.1" },
  modules: loaded.modules.map((entry) => {
    const own = boundaryCast<Record<string, unknown>>(entry.config, "host");
    if (entry.use === "@michaelthielemann/kestrel-persistence-sqlite")
      return { ...entry, config: { ...own, file: join(dataDir, "kestrel.db") } };
    if (entry.use === "@michaelthielemann/kestrel-replication-sqlite")
      return { ...entry, config: { ...own, file: join(dataDir, "replication.db") } };
    if (entry.use === "@michaelthielemann/kestrel-blobstore-filesystem")
      return { ...entry, config: { ...own, root: join(dataDir, "blobs") } };
    if (entry.use === "@michaelthielemann/kestrel-ratelimit-memory")
      return { ...entry, config: { buckets: { login: ATTACK_LIMIT, passwordCheck: ATTACK_LIMIT } } };
    return entry;
  }),
};
const modules = await loadModules(root, config);
const pipelines = await loadPipelines(root, "pipelines");
const kestrel = await boot({ config, modules: modules, pipelines, root, logger: consoleLogger });
mkdirSync(dirname(openapiFile), { recursive: true });
writeFileSync(
  openapiFile,
  JSON.stringify(generateOpenApi(kestrel, { title: "Kestrel reference instance", version: "0.0.0" })),
);
await kestrel.start();

const stop = (): void => {
  void kestrel.stop().then(
    () => process.exit(0),
    () => process.exit(1),
  );
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
