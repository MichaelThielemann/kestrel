import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { boot, definePipeline, type Kestrel } from "../packages/core/src/index.ts";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { loadConfig, loadModules, loadPipelines } from "../packages/core/src/load.ts";
import type { KestrelConfigInput } from "../packages/core/src/defineConfig.ts";
import { runUpgradeCli } from "../packages/upgrade/src/plugin.ts";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PROJECT = join(ROOT, "examples", "minimal");
export const trigger = { kind: "http", name: "test" } as const;

/** The fixtures `upgradeFromFixtures` reads: the last release of the previous major, the release the `ops-published-runtime` job installs and the last published release of the current one. */
export const FIXTURE_VERSIONS = ["5.8.1", "6.0.1", "6.1.0"] as const;
export type FixtureVersion = (typeof FIXTURE_VERSIONS)[number];

/** The answer `kestrel upgrade migrate` needs for the item of the 5.8.1 fixture whose original is missing. */
export const MISSING_ORIGINAL_ANSWERS = { "media-default:id-key-layout:missing-original": "keep" };

export interface FixtureManifest {
  version: string;
  password: { admin: string };
  media: Record<string, { id: string; key: string; folder: string; filename: string }>;
  missingOriginal: string;
  duplicatedVariant?: { mediaId: string; size: string; rows: number };
  imageSizes: string[];
  /** The image sizes the instance booted with and, from 6.1 on, the module options it booted with beyond the reference configuration of its release, keyed by package name without the scope. */
  config: { images: { sizes: unknown[] }; modules?: Record<string, Record<string, unknown>> };
  collections: Record<string, number>;
  backup: { key: string; versions: string[] };
}

export function fixtureDir(version: FixtureVersion): string {
  return join(ROOT, "fixtures", "upgrade", version);
}

export function readManifest(version: FixtureVersion): FixtureManifest {
  return boundaryCast<FixtureManifest>(
    JSON.parse(readFileSync(join(fixtureDir(version), "manifest.json"), "utf8")),
    "json",
  );
}

/** A copy of a fixture's database and blob tree under `work`. */
export interface FixtureCopy {
  db: string;
  blobs: string;
}

export function copyFixture(version: FixtureVersion, work: string): FixtureCopy {
  const copy = { db: join(work, "kestrel.db"), blobs: join(work, "blobs") };
  copyFileSync(join(fixtureDir(version), "kestrel.db"), copy.db);
  cpSync(join(fixtureDir(version), "blobs"), copy.blobs, { recursive: true });
  return copy;
}

/** The sha256 of every file under `dir`, keyed by its path relative to `dir`. */
export function hashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else
        out[relative(dir, full).split("\\").join("/")] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

export function query(db: string, sql: string): Array<Record<string, unknown>> {
  const handle = new DatabaseSync(db, { readOnly: true });
  try {
    return boundaryCast<Array<Record<string, unknown>>>(handle.prepare(sql).all(), "host");
  } finally {
    handle.close();
  }
}

export function databaseState(db: string): Record<string, unknown> {
  const tables = query(
    db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).map((r) => String(r.name));
  return Object.fromEntries(tables.map((table) => [table, query(db, `SELECT * FROM "${table}" ORDER BY id`)]));
}

export async function cli(argv: string[]): Promise<{ code: number; out: string; errors: string }> {
  const out: string[] = [];
  const errors: string[] = [];
  const code = await runUpgradeCli(argv, { stdout: (l) => out.push(l), stderr: (l) => errors.push(l) });
  return { code, out: out.join("\n"), errors: errors.join("\n") };
}

/** The module configs of the reference instance as `kestrel.config.ts` writes them, keyed by package name. */
export async function projectModuleConfigs(): Promise<Map<string, unknown>> {
  const input = await loadConfig(join(PROJECT, "kestrel.config.ts"));
  return new Map(input.modules.map((m) => [m.use, m.config ?? {}]));
}

const ONE_SHOT_OPTIONS = new Set(["recovery"]);

/** The config of the reference module `use` with the lasting options the fixture's instance booted with laid over it; one-shot options such as `recovery` are left out. */
export function bootedConfig(manifest: FixtureManifest, use: string, config: unknown): Record<string, unknown> {
  const own = boundaryCast<Record<string, unknown>>(config ?? {}, "host");
  const booted = manifest.config.modules?.[use.replace("@michaelthielemann/", "")] ?? {};
  return { ...own, ...Object.fromEntries(Object.entries(booted).filter(([option]) => !ONE_SHOT_OPTIONS.has(option))) };
}

/**
 * Boots the reference instance of this release on a fixture copy with the image sizes and the module options the fixture recorded, without
 * cron triggers, with `reconcileForUpgradeCheck` (`media.reconcile`), `rebuildLinksForUpgradeCheck` (`links.rebuild`) and `renderPagesForUpgradeCheck` (`delivery.markAll:pages`) added and its HTTP server on a free port.
 */
export async function bootCurrent(
  copy: FixtureCopy,
  manifest: FixtureManifest,
): Promise<{ kestrel: Kestrel; base: string }> {
  const input = await loadConfig(join(PROJECT, "kestrel.config.ts"));
  const modules = input.modules.map((entry) => {
    const config = bootedConfig(manifest, entry.use, entry.config);
    const m = { ...entry, config };
    if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
      return { ...m, config: { ...config, root: copy.blobs } };
    if (
      m.use === "@michaelthielemann/kestrel-persistence-sqlite" ||
      m.use === "@michaelthielemann/kestrel-replication-sqlite"
    )
      return { ...m, config: { ...config, file: copy.db } };
    if (m.use === "@michaelthielemann/kestrel-images-default")
      return { ...m, config: { ...config, sizes: manifest.config.images.sizes } };
    return m;
  });
  const http = boundaryCast<Record<string, unknown>>(input.http ?? {}, "host");
  const config: KestrelConfigInput = {
    ...input,
    http: { ...http, port: 0, host: "127.0.0.1" },
    modules,
    triggers: input.triggers.filter((t) => !("cron" in t)),
  };
  const loaded = await loadModules(PROJECT, config);
  const pipelines = [
    ...(await loadPipelines(PROJECT, "pipelines")),
    definePipeline({ name: "reconcileForUpgradeCheck", steps: ["media.reconcile"] }),
    definePipeline({ name: "rebuildLinksForUpgradeCheck", steps: ["links.rebuild"] }),
    definePipeline({ name: "renderPagesForUpgradeCheck", steps: ["delivery.markAll:pages"] }),
  ];
  const kestrel = await boot({ config, modules: loaded, pipelines, root: PROJECT });
  const started = await kestrel.start();
  if (started.http === undefined) throw new Error("the HTTP server did not start");
  return { kestrel, base: `http://127.0.0.1:${started.http.port}` };
}

/** Waits until no output of the static export is marked for a re-render or claimed by one, and every key in `keys` exists. */
export async function exportSettled(copy: FixtureCopy, keys: readonly string[]): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const busy = query(
      copy.db,
      "SELECT COUNT(*) AS n FROM delivery_publish_status WHERE staleAt IS NOT NULL OR claimedBy IS NOT NULL",
    )[0]?.n;
    if (busy === 0 && keys.every((key) => existsSync(join(copy.blobs, key)))) return;
    await new Promise((settle) => setTimeout(settle, 50));
  }
  throw new Error(`the static export did not settle; waiting for ${keys.join(", ")}`);
}
