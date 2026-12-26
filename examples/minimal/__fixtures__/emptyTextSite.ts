import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { boot, silentLogger, type BootInput, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export type Json = Record<string, unknown>;

export interface Answer {
  status: number;
  json: Json;
}

export interface Site {
  request(method: string, path: string, json?: unknown): Promise<Answer>;
  saved(method: string, path: string, json?: unknown): Promise<Json>;
  /** Runs a pipeline of the example as its schedule does. */
  scheduled(pipeline: string): Promise<void>;
  /** Resolves once the empty texts are converted and no module builds an index any more. */
  settled(): Promise<void>;
  lines: string[];
  warned: string[];
  stop(): Promise<void>;
}

/** What a test changes in the example before it starts. */
export interface Changes {
  config?: (use: string, config: Json) => Json;
  steps?: Readonly<Record<string, readonly string[]>>;
  last?: ModuleDefinition;
}

/** What the example with its data in `dataDir` boots from. */
export async function bootInput(dataDir: string, { config: changed = (_use, own) => own, steps = {}, last }: Changes = {}): Promise<BootInput & { lines: string[]; warned: string[] }> {
  const places: Record<string, Json> = {
    "persistence-sqlite": { file: join(dataDir, "kestrel.db") },
    "replication-sqlite": { file: join(dataDir, "replication.db") },
    "blobstore-filesystem": { root: join(dataDir, "blobs") },
  };
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: { ...boundaryCast<Json>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    modules: loaded.modules.map((m) => {
      const use = m.use.replace("@michaelthielemann/kestrel-", "");
      return { ...m, config: changed(use, { ...boundaryCast<Json>(m.config, "host"), ...places[use] }) };
    }),
  };
  const lines: string[] = [];
  const warned: string[] = [];
  const logger = { ...silentLogger, info: (message: string) => void lines.push(message), warn: (message: string) => void warned.push(message) };
  const modules = await loadModules(root, config);
  if (last !== undefined) {
    config.modules.push({ use: "last", config: {} });
    modules.last = last;
  }
  return { config, modules, pipelines: (await loadPipelines(root, "pipelines")).map((pipeline) => ({ ...pipeline, steps: steps[pipeline.name] ?? pipeline.steps })), root, validateOutput: true, logger, lines, warned };
}

/** Whether the stored empty texts of the example in `dataDir` are converted. */
export const isConverted = (dataDir: string): boolean => rowsOf(dataDir, "kestrel_storage_versions").some(({ module }) => module === "content/default");

const STALLED_MS = 120_000;

async function untilNothingIs(left: () => unknown[]): Promise<void> {
  for (let [before, since] = ["", Date.now()]; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const now = JSON.stringify(left());
    if (now === "[]") return;
    if (now !== before) [before, since] = [now, Date.now()];
    if (Date.now() - since > STALLED_MS) throw new Error(`two minutes without progress: ${now}`);
  }
}

const unconverted = (dataDir: string): string[] => (isConverted(dataDir) ? [] : ["the stored empty texts"]);

/** The example like {@link serving}, once the stored empty texts are converted. */
export async function started(dataDir: string, changes?: Changes): Promise<Site> {
  const site = await serving(dataDir, changes);
  await untilNothingIs(() => unconverted(dataDir));
  return site;
}

/** The example over HTTP with its data in `dataDir`, signed in, while it may still convert the stored empty texts. */
export async function serving(dataDir: string, changes?: Changes): Promise<Site> {
  const { lines, warned, ...input } = await bootInput(dataDir, changes);
  const kestrel: Kestrel = await boot(input);
  const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
  let token = "";
  const request = async (method: string, path: string, json?: unknown): Promise<Answer> => {
    const headers: Record<string, string> = token === "" ? {} : { authorization: `Bearer ${token}` };
    if (json !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(`${base}${path}`, { method, headers, ...(json === undefined ? {} : { body: JSON.stringify(json) }) });
    return { status: response.status, json: boundaryCast<Json>(await response.json(), "json") };
  };
  const saved = async (method: string, path: string, json?: unknown): Promise<Json> => {
    const answer = await request(method, path, json);
    if (answer.status !== 200) throw new Error(`${method} ${path} answered ${answer.status}: ${JSON.stringify(answer.json)}`);
    return answer.json;
  };
  token = String((await saved("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
  const scheduled = async (pipeline: string): Promise<void> => {
    const { status, error } = await kestrel.run(pipeline, { trigger: { kind: "cron", name: pipeline } });
    if (status !== 200) throw new Error(`${pipeline} ended with ${status}: ${error ?? ""}`);
  };
  const settled = (): Promise<void> => untilNothingIs(() => [...unconverted(dataDir), ...kestrel.health().modules.filter((module) => module.ok && module.progress !== undefined)]);
  return { request, saved, scheduled, settled, lines, warned, stop: async () => void (await kestrel.stop()) };
}

/** Runs `use` on the database file of an example in `dataDir`. */
export function withDatabase<T>(dataDir: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dataDir, "kestrel.db"));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** The stored rows of `table`, in the order of their ids. */
export const rowsOf = (dataDir: string, table: string): Json[] => withDatabase(dataDir, (db) => db.prepare(`SELECT * FROM "${table}" ORDER BY id`).all().map((row) => ({ ...row })));

/** Every file below `folder` with its content. */
export function filesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((name) => statSync(join(folder, name)).isFile())
    .sort()
    .map((name) => `${name} ${readFileSync(join(folder, name)).toString("base64")}`);
}
