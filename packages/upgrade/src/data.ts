import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { isErr } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { OFFLINE_COMMAND, refusalOf, runShapeMigrations } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { trackTempDir, untrackTempDir } from "./cleanup.ts";
import { countColumn, existingColumns } from "./dataColumns.ts";
import { columnTypeFindings, declaredFieldOf } from "./dataColumnType.ts";
import { jsonBodyLimitFindings } from "./dataJsonBodyLimit.ts";
import { mediaLengthFindings } from "./dataMediaLength.ts";
import { slugLengthFindings } from "./dataSlugLength.ts";
import { notAReferenceFindings } from "./dataNotAReference.ts";
import { redirectReservedPathFindings } from "./dataRedirects.ts";
import { reservedFieldCounts, reservedFieldFindings } from "./dataReservedFields.ts";
import { undeliveredOutputFindings } from "./dataUndeliveredOutputs.ts";
import { uncleanHtmlFindings } from "./dataUncleanHtml.ts";
import { unstorableCharacterFindings } from "./dataUnstorable.ts";
import { accountFindings } from "./dataUsernameFold.ts";
import { errorText, isRecord, spaceHint } from "./guards.ts";
import type { DataContentField, DataContentModel, DataContentType, DataRoute, UpgradePlugin } from "./plugin.ts";
import { detectPlugin } from "./pluginRules.ts";
import { loadIssuesAsFindings } from "./project.ts";
import { CONSISTENT_COPY_HINT, copySpaceHint, quickCheck } from "./quickCheck.ts";
import { summarize, type Finding, type UpgradeReport } from "./report.ts";
import { hookFailedFinding, upgradingDocs } from "./ruleHelpers.ts";
import { loadModuleConfigs, projectStorages, type ModuleConfigs } from "./storages.ts";
import { toolVersion } from "./versions.ts";

export interface DataStepResult {
  exitCode: number;
  report?: UpgradeReport;
  error?: string;
}

const QUEUE_SCHEMA = {
  name: "string",
  payload: "json",
  pipeline: "string",
  state: "string",
  attempts: "number",
  createdAt: "number",
  availableAt: "number",
  lockedAt: "number",
  lockedBy: "string",
  finishedAt: "number",
  error: "string",
  runId: "string",
} as const;

interface QueueRow extends Document {
  name: string;
  pipeline: string | null;
}

async function copyWithSiblings(file: string, dir: string): Promise<string> {
  const dest = join(dir, "kestrel.db");
  await copyFile(file, dest);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${file}${suffix}`)) await copyFile(`${file}${suffix}`, `${dest}${suffix}`);
  }
  return dest;
}

interface PersistenceSqliteModule {
  createPersistenceSqlite(config: { file: string; incompatibleColumns?: "warn" }, deps?: { logger?: unknown }): Persistence & { close(): void };
}

async function loadProjectPersistenceSqlite(root: string): Promise<PersistenceSqliteModule | undefined> {
  try {
    const require = createRequire(pathToFileURL(resolve(root, "package.json")).href);
    const implFile = require.resolve("@michaelthielemann/kestrel-persistence-sqlite/impl");
    const mod: unknown = await import(pathToFileURL(implFile).href);
    return boundaryCast<PersistenceSqliteModule>(mod, "host");
  } catch {
    return undefined;
  }
}

async function queueFindings(db: Persistence): Promise<{ findings: Finding[]; error?: string }> {
  const ensured = await db.ensureCollection("events_queue", QUEUE_SCHEMA);
  if (isErr(ensured)) return { findings: [], error: `could not read the events_queue collection: ${ensured.error.message}` };

  const unfanned = await db.findMany<QueueRow>("events_queue", { pipeline: null, state: { in: ["pending", "running"] } }, { limit: 10_000 });
  if (isErr(unfanned)) return { findings: [], error: `could not read pending/running rows from events_queue: ${unfanned.error.message}` };
  const dead = await db.findMany<QueueRow>("events_queue", { pipeline: null, state: "dead" }, { limit: 10_000 });
  if (isErr(dead)) return { findings: [], error: `could not read dead rows from events_queue: ${dead.error.message}` };

  const byEvent = new Map<string, number>();
  for (const row of unfanned.value.items) byEvent.set(row.name, (byEvent.get(row.name) ?? 0) + 1);

  const findings: Finding[] = [...byEvent.entries()].map(([event, n]) => ({
    id: `data/queue-unfanned:${event}`,
    rule: "data/queue-unfanned",
    severity: "warning",
    tier: "data",
    where: { path: event },
    message: `${n} stored event(s) named "${event}" are not yet fanned out to a pipeline`,
    suggestion: "at the first 6.0 tick these fan out to every pipeline subscribed then; drain the queue at cutover",
    fix: { kind: "none" },
    docs: upgradingDocs("cutover"),
  }));

  const deadRows = dead.value.items;
  if (deadRows.length > 0) {
    findings.push({
      id: "data/queue-dead-unassigned",
      rule: "data/queue-dead-unassigned",
      severity: "info",
      tier: "data",
      where: {},
      message: `${deadRows.length} dead-letter row(s) have no pipeline assigned`,
      suggestion: "a retry re-fans them out to every pipeline currently subscribed",
      fix: { kind: "none" },
      docs: upgradingDocs("cutover"),
    });
  }
  return { findings };
}

function contentDefaultModel(config: unknown): DataContentModel | undefined {
  if (!isRecord(config) || !isRecord(config.types)) return undefined;
  const types: Record<string, DataContentType> = {};
  for (const [typeName, type] of Object.entries(config.types)) {
    if (!isRecord(type) || !isRecord(type.fields)) continue;
    const fields: Record<string, DataContentField> = {};
    for (const [field, def] of Object.entries(type.fields)) {
      fields[field] = { localized: isRecord(def) && def.localized === true, ...declaredFieldOf(isRecord(def) ? def.type : def) };
    }
    types[typeName] = { fields };
  }
  const locales = config.locales;
  return {
    types,
    ...(Array.isArray(locales) ? { locales: locales.filter((l): l is string => typeof l === "string") } : {}),
    ...(typeof config.defaultLocale === "string" ? { defaultLocale: config.defaultLocale } : {}),
  };
}

function siteDefaultRoutes(config: unknown): Pick<DataContentModel, "routes" | "mounts"> | undefined {
  if (!isRecord(config) || !isRecord(config.routes)) return undefined;
  const routes: Record<string, DataRoute> = {};
  for (const [type, route] of Object.entries(config.routes)) {
    if (!isRecord(route)) continue;
    routes[type] = {
      ...(typeof route.slugField === "string" ? { slugField: route.slugField } : {}),
      ...(isRecord(route.liveWhen) ? { liveWhen: route.liveWhen } : {}),
      ...(typeof route.parentField === "string" ? { parentField: route.parentField } : {}),
      ...(route.mount === true ? { mount: true } : {}),
    };
  }
  const mounts = config.mounts;
  const target = typeof config.mountTarget === "string" ? { target: config.mountTarget } : {};
  return { routes, ...(isRecord(mounts) && typeof mounts.type === "string" && typeof mounts.field === "string" ? { mounts: { type: mounts.type, field: mounts.field, ...target } } : {}) };
}

const CONFIG_CHECKS: ReadonlyArray<{ rule: string; modules: readonly string[] }> = [
  { rule: "data/redirect-reserved-paths", modules: ["redirects-default"] },
  { rule: "data/site-media-leftovers", modules: ["blobstore-filesystem", "delivery-static"] },
  { rule: "data/blobstore-tmp-suffix", modules: ["blobstore-filesystem"] },
  { rule: "data/undelivered-outputs", modules: ["delivery-static"] },
  { rule: "data/unclean-html", modules: ["validate-jsonschema"] },
  { rule: "data/deep-html", modules: ["validate-jsonschema"] },
];

const MODEL_CHECKS: ReadonlyArray<{ rule: string; modules: readonly string[] }> = [
  { rule: "data/underscore-field-stored", modules: ["content-default"] },
  { rule: "data/translation-slug", modules: ["content-default", "site-default"] },
];

function configLoadFailedFinding(problem: string, plugin: UpgradePlugin | undefined): Finding {
  const builtInModel = plugin?.dataModel === undefined;
  const skipped = [...(builtInModel ? MODEL_CHECKS : []), ...CONFIG_CHECKS].map((check) => `${check.rule} (${check.modules.join(", ")})`).join(", ");
  const hookless = plugin !== undefined && builtInModel ? `, and the "${plugin.kind}" plugin provides no dataModel hook` : "";
  return {
    id: "data/config-load-failed",
    rule: "data/config-load-failed",
    severity: "error",
    tier: "data",
    where: {},
    message: `the module configs could not be loaded: ${problem}${hookless}; these checks read a module config and did not run: ${skipped}`,
    suggestion:
      plugin === undefined
        ? "fix kestrel.config.ts so it loads (with the environment it reads), then run data again"
        : `make kestrel.config.ts or the "${plugin.kind}" plugin load the project, then run data again${builtInModel ? `; implementing dataModel(root) on the plugin, or counting with --data-report, covers the content model` : ""}`,
    fix: { kind: "manual" },
    docs: upgradingDocs("data-config-load-failed"),
  };
}

function builtInDataModel(configs: ModuleConfigs): DataContentModel | undefined {
  const model = contentDefaultModel(configs.configs.get("content-default"));
  const routes = configs.configs.has("site-default") ? siteDefaultRoutes(configs.configs.get("site-default")) : undefined;
  return model === undefined || routes === undefined ? model : { ...model, ...routes };
}

async function activeDataModel(root: string, configs: ModuleConfigs, plugin: UpgradePlugin | undefined): Promise<{ model?: DataContentModel | undefined; issues: Finding[] }> {
  if (plugin?.dataModel === undefined) return { model: builtInDataModel(configs), issues: [] };
  try {
    return { model: await plugin.dataModel(root), issues: [] };
  } catch (err) {
    return { issues: [hookFailedFinding(plugin.kind, "dataModel", err)] };
  }
}

const SLUG_PAGE = 500;
const SLUG_SHOWN = 20;

function present(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

function matches(stored: unknown, expected: unknown): boolean {
  if (typeof expected === "boolean") return expected ? stored === true || stored === 1 || stored === "1" || stored === "true" : stored === false || stored === 0 || stored === "0" || stored === "false";
  const scalar = (value: unknown): string | undefined => (typeof value === "string" || typeof value === "number" ? String(value) : undefined);
  return scalar(stored) !== undefined && scalar(stored) === scalar(expected);
}

interface SlugHit {
  id: string;
  locale: string;
  copyable: string | null;
}

interface SegmentHit {
  id: string;
  locale: string;
  below: string;
}

interface RoutedRows {
  typeName: string;
  route: DataRoute;
  fields: Record<string, { localized?: boolean }>;
  rows: Map<string, Document>;
}

function columnOf(fields: Record<string, { localized?: boolean }>, field: string, locale: string): string {
  return fields[field]?.localized === true ? localizedColumn(field, locale) : field;
}

async function readRouted(db: Persistence, typeName: string, fields: Record<string, { localized?: boolean }>, route: DataRoute, locales: readonly string[]): Promise<Map<string, Document>> {
  const columns: Record<string, "string"> = {};
  const wanted = [...Object.keys(fields).filter((field) => fields[field]?.localized === true), route.slugField ?? "slug", ...Object.keys(route.liveWhen ?? {})];
  for (const locale of locales) for (const field of wanted) columns[columnOf(fields, field, locale)] = "string";
  if (route.parentField !== undefined) columns[route.parentField] = "string";
  const rows = new Map<string, Document>();
  try {
    if (isErr(await db.ensureCollection(typeName, columns))) return rows;
  } catch {
    return rows;
  }
  for (let offset = 0; ; offset += SLUG_PAGE) {
    const page = await db.findMany<Document>(typeName, {}, { sort: { id: "asc" }, limit: SLUG_PAGE, offset });
    if (isErr(page)) return rows;
    for (const row of page.value.items) rows.set(row.id, row);
    if (page.value.items.length < SLUG_PAGE) return rows;
  }
}

async function mountAssignments(db: Persistence, mounts: DataContentModel["mounts"]): Promise<Record<string, string>> {
  if (mounts === undefined) return {};
  try {
    if (isErr(await db.ensureCollection(mounts.type, { [mounts.field]: "json" }))) return {};
    const page = await db.findMany<Document>(mounts.type, {}, { limit: 1 });
    const value = isErr(page) ? undefined : page.value.items[0]?.[mounts.field];
    return isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")) : {};
  } catch {
    return {};
  }
}

function listed<T>(items: readonly T[], text: (item: T) => string): string {
  return `${items.slice(0, SLUG_SHOWN).map(text).join(", ")}${items.length > SLUG_SHOWN ? `, and ${items.length - SLUG_SHOWN} more` : ""}`;
}

async function translationSlugFindings(db: Persistence, model: DataContentModel | undefined): Promise<Finding[]> {
  const locales = model?.locales ?? [];
  if (model?.routes === undefined || locales.length === 0) return [];
  const defaultLocale = model.defaultLocale ?? locales[0] ?? "";
  const routed: RoutedRows[] = [];
  for (const [typeName, route] of Object.entries(model.routes)) {
    const type = model.types[typeName];
    if (type === undefined) continue;
    routed.push({ typeName, route, fields: type.fields, rows: await readRouted(db, typeName, type.fields, route, locales) });
  }
  const mounted = await mountAssignments(db, model.mounts);
  const mountTarget = routed.find((r) => r.typeName === (model.mounts?.target ?? "pages"));
  const findings: Finding[] = [];
  for (const { typeName, route, fields, rows } of routed) {
    const slugField = route.slugField ?? "slug";
    const localized = Object.keys(fields).filter((field) => fields[field]?.localized === true);
    const live = (row: Document, locale: string): boolean => Object.entries(route.liveWhen ?? {}).every(([field, expected]) => matches(row[columnOf(fields, field, locale)], expected));
    const own = (row: Document | undefined, locale: string, of = fields, slug = slugField): boolean => row !== undefined && present(row[columnOf(of, slug, locale)]);
    const missingAbove = (row: Document, locale: string): string | undefined => {
      let at: Document | undefined = row;
      for (let depth = 0; at !== undefined && depth < 64; depth++) {
        const parentId: unknown = route.parentField === undefined ? undefined : at[route.parentField];
        if (typeof parentId === "string" && parentId !== "") {
          const parent = rows.get(parentId);
          if (!own(parent, locale)) return `${typeName}/${parentId}`;
          at = parent;
          continue;
        }
        const page = at === row && route.mount === true ? mounted[typeName] : undefined;
        if (page !== undefined && mountTarget !== undefined) {
          const holder = mountTarget.rows.get(page);
          if (!own(holder, locale, mountTarget.fields, mountTarget.route.slugField ?? "slug")) return `${mountTarget.typeName}/${page}`;
        }
        return undefined;
      }
      return undefined;
    };
    const slugHits: SlugHit[] = [];
    const segmentHits: SegmentHit[] = [];
    for (const row of rows.values()) {
      const source = row[columnOf(fields, slugField, defaultLocale)];
      const copyable = live(row, defaultLocale) && typeof source === "string" && source !== "" ? source : null;
      for (const locale of locales) {
        if (!live(row, locale)) continue;
        if (!own(row, locale)) {
          if (fields[slugField]?.localized === true && locale !== defaultLocale && localized.some((field) => present(row[columnOf(fields, field, locale)]))) slugHits.push({ id: row.id, locale, copyable });
          continue;
        }
        const below = missingAbove(row, locale);
        if (below !== undefined) segmentHits.push({ id: row.id, locale, below });
      }
    }
    const name = (hit: { id: string; locale: string }): string => `${hit.id} (${hit.locale})`;
    if (slugHits.length > 0) {
      const copyable = slugHits.filter((hit) => hit.copyable !== null);
      const manual = slugHits.filter((hit) => hit.copyable === null);
      const parts = [
        ...(copyable.length === 0 ? [] : [`the default locale is published, so its slug is public already and can be copied: ${listed(copyable, (hit) => `${name(hit)}: "${hit.copyable ?? ""}"`)}`]),
        ...(manual.length === 0 ? [] : [`the default locale is not published, so give each a new slug or withdraw it: ${listed(manual, name)}`]),
      ];
      findings.push({
        id: `data/translation-slug:${typeName}`,
        rule: "data/translation-slug",
        severity: "error",
        tier: "data",
        where: { path: typeName },
        message: `${slugHits.length} translation(s) of "${typeName}" are published without a slug of their own, so 6.0.0 serves none of them and refuses to save them published: ${listed(slugHits, name)}`,
        suggestion: `set a slug in that locale or withdraw the translation; ${parts.join("; ")}`,
        fix: { kind: "manual" },
        docs: upgradingDocs("data-translation-slug"),
      });
    }
    if (segmentHits.length > 0) {
      findings.push({
        id: `data/translation-slug:${typeName}:below`,
        rule: "data/translation-slug",
        severity: "error",
        tier: "data",
        where: { path: typeName },
        message: `${segmentHits.length} document(s) of "${typeName}" are published below a page without a slug in their locale, so 6.0.0 gives them no path there: ${listed(segmentHits, (hit) => `${name(hit)} below ${hit.below}`)}`,
        suggestion: "give the page above a slug in that locale, or withdraw the documents below it in that locale",
        fix: { kind: "manual" },
        docs: upgradingDocs("data-translation-slug"),
      });
    }
  }
  return findings;
}

async function pluginDataFindings(db: Persistence, root: string, plugin: UpgradePlugin | undefined, model: DataContentModel | undefined): Promise<Finding[]> {
  if (plugin?.dataFindings === undefined) return [];
  try {
    return [...(await plugin.dataFindings(db, root, model))];
  } catch (err) {
    return [hookFailedFinding(plugin.kind, "dataFindings", err)];
  }
}

function contentFieldsOf(model: DataContentModel): Array<{ typeName: string; field: string; localized: boolean }> {
  const out: Array<{ typeName: string; field: string; localized: boolean }> = [];
  for (const [typeName, type] of Object.entries(model.types)) {
    for (const [field, def] of Object.entries(type.fields)) out.push({ typeName, field, localized: def.localized === true });
  }
  return out;
}

function declaredFieldsByType(model: DataContentModel): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [typeName, type] of Object.entries(model.types)) out.set(typeName, new Set(Object.keys(type.fields)));
  return out;
}

function localesOf(model: DataContentModel): string[] {
  return model.locales === undefined ? [] : [...model.locales];
}

async function underscoreFieldCounts(file: string, db: Persistence, contentModel: DataContentModel): Promise<Record<string, Record<string, number | null>>> {
  const locales = localesOf(contentModel);
  const declaredFields = declaredFieldsByType(contentModel);
  const columnsByType = new Map<string, Set<string> | undefined>();
  const counts: Record<string, Record<string, number | null>> = {};
  for (const { typeName, field, localized } of contentFieldsOf(contentModel)) {
    const shadowField = field.startsWith("_") ? field : `_${field}`;
    const isOrphanProbe = shadowField !== field;
    if (isOrphanProbe && declaredFields.get(typeName)?.has(shadowField)) continue;
    if (!columnsByType.has(typeName)) columnsByType.set(typeName, existingColumns(file, typeName));
    const columns = columnsByType.get(typeName);
    const columnsOf = localized ? locales.map((locale) => ({ locale, column: localizedColumn(shadowField, locale) })) : [{ locale: "unlocalized", column: shadowField }];
    if (isOrphanProbe && (columns === undefined || !columnsOf.some((c) => columns.has(c.column)))) continue;

    const perLocale: Record<string, number | null> = {};
    for (const { locale, column } of columnsOf) {
      if (columns === undefined || !columns.has(column)) {
        perLocale[locale] = null;
        continue;
      }
      perLocale[locale] = await countColumn(db, typeName, column);
    }
    counts[`${typeName}.${shadowField}`] = perLocale;
  }
  return counts;
}

function describeCounts(counts: Record<string, number | null>): string {
  return Object.entries(counts)
    .map(([locale, n]) => {
      if (n === null) return locale === "unlocalized" ? "not counted" : `not counted in "${locale}"`;
      return locale === "unlocalized" ? `${n} stored value(s)` : `${n} in "${locale}"`;
    })
    .join(", ");
}

function underscoreFieldFindings(counts: Record<string, Record<string, number | null>>): Finding[] {
  const findings: Finding[] = [];
  for (const [key, perLocale] of Object.entries(counts)) {
    if (Object.values(perLocale).every((n) => n === 0)) continue;
    findings.push({
      id: `data/underscore-field-stored:${key}`,
      rule: "data/underscore-field-stored",
      severity: "warning",
      tier: "data",
      where: { path: key },
      message: `"${key}": ${describeCounts(perLocale)}`,
      suggestion: "copy the stored values to the declared field with a migration (defineMigration), then empty the old column",
      fix: { kind: "none" },
      docs: upgradingDocs("model-underscore-field"),
    });
  }
  return findings;
}

const NO_BLOBS: Blobstore = {
  put: async () => err(failure("TRANSIENT", "the data command reads no blob store")),
  get: async () => err(failure("TRANSIENT", "the data command reads no blob store")),
  remove: async () => err(failure("TRANSIENT", "the data command reads no blob store")),
  move: async () => err(failure("TRANSIENT", "the data command reads no blob store")),
  list: async () => err(failure("TRANSIENT", "the data command reads no blob store")),
};

function storageFinding(id: string, severity: Finding["severity"], module: string, message: string, suggestion: string): Finding {
  return { id: `data/storage-shape:${id}`, rule: "data/storage-shape", severity, tier: "data", where: { module }, message, suggestion, fix: { kind: "none" }, docs: upgradingDocs("data-storage-shape") };
}

/**
 * `data/storage-shape`: runs the `detect` of every storage migration of the modules whose collections
 * `file` holds, taken from each module's own `./storage` export as the project at `root` has it
 * installed, against `db` (a verified copy of `file`); nothing is applied and no version row is
 * written. The module configs are `moduleConfigs` when given, and otherwise come from
 * `kestrel.config.ts`, or through the host plugin among `plugins` when that file does not load by
 * itself; when neither loads, a warning says the check ran with the defaults. A module with data in
 * an older shape, or with a stored version this release does not read, is an error naming the
 * migration, the command that runs it and the module's storage version, before whose first start it has to run.
 */
export async function storageFindings(root: string, file: string, db: Persistence, plugins: readonly UpgradePlugin[] = [], moduleConfigs?: ModuleConfigs): Promise<Finding[]> {
  const { storages, unresolved, configProblem } = await projectStorages(root, file, moduleConfigs === undefined ? { plugins } : { moduleConfigs });
  const findings: Finding[] = unresolved.map((u) =>
    storageFinding(u.package, "warning", u.package, `the database holds ${u.collections.join(", ")}, but the installed ${u.package} has no ./storage export, so the storage shape of its data was not checked`, "install the packages of the release you update to, then run data again"),
  );
  if (configProblem !== undefined && storages.length > 0) {
    findings.push(storageFinding("config", "warning", "", `${configProblem}; the storage shape was checked with the modules' default config, such as the media key prefix "media/"`, "make kestrel.config.ts load (with the environment it reads), then run data again"));
  }
  if (storages.length === 0) return findings;
  const run = await runShapeMigrations({ storages, db, blobs: NO_BLOBS, apply: false, plan: false, blobWrites: false });
  if (isErr(run)) return [...findings, storageFinding("detect-failed", "warning", "", `the storage migrations could not detect the old shape: ${run.error.message}`, "run kestrel upgrade migrate --plan on a copy of the data to see what it would convert")];
  for (const module of run.value.modules) {
    const refusal = refusalOf(module, "check");
    if (refusal === null) continue;
    findings.push(storageFinding(module.module, "error", module.module, refusal, module.state === "pending" ? `stop the instance, copy the database and the blob store, and run \`${OFFLINE_COMMAND}\` on the copy before the first start of ${module.version} or later` : "restore the data that belongs to this release"));
  }
  return findings;
}

interface BlobstoreFilesystemInfo {
  root: string;
}

function blobstoreFilesystemConfig(configs: ModuleConfigs): BlobstoreFilesystemInfo | undefined {
  const config = configs.configs.get("blobstore-filesystem");
  return isRecord(config) && typeof config.root === "string" ? { root: config.root } : undefined;
}

const MEDIA_ID_PAGE = 500;
const LEFTOVER_NAMES_SHOWN = 10;

async function mediaIdsOf(db: Persistence): Promise<Set<string>> {
  const ids = new Set<string>();
  try {
    const ensured = await db.ensureCollection("media_items", {});
    if (isErr(ensured)) return ids;
    let cursor: string | null = null;
    for (;;) {
      const page: Awaited<ReturnType<typeof db.findMany<Document>>> = await db.findMany<Document>("media_items", cursor === null ? {} : { id: { gt: cursor } }, { sort: { id: "asc" }, limit: MEDIA_ID_PAGE });
      if (isErr(page)) return ids;
      for (const item of page.value.items) ids.add(item.id);
      if (page.value.items.length < MEDIA_ID_PAGE) return ids;
      cursor = page.value.items[page.value.items.length - 1]!.id;
    }
  } catch {
    return ids;
  }
}

function scanIncompleteFinding(id: string, severity: Finding["severity"], path: string, message: string, suggestion: string): Finding {
  return { id: `data/blobstore-scan-incomplete:${id}`, rule: "data/blobstore-scan-incomplete", severity, tier: "data", where: { path }, message, suggestion, fix: { kind: "manual" }, docs: upgradingDocs("data-blobstore-scan-incomplete") };
}

function errorCode(thrown: unknown): string | undefined {
  return isRecord(thrown) && typeof thrown.code === "string" ? thrown.code : undefined;
}

async function siteMediaLeftoversFindings(root: string, blobstore: BlobstoreFilesystemInfo, deliveryConfig: Record<string, unknown>, mediaIds: ReadonlySet<string>): Promise<Finding[]> {
  const deliveryPrefix = typeof deliveryConfig.prefix === "string" ? deliveryConfig.prefix : "";
  const media = deliveryConfig.media;
  const target = isRecord(media) && typeof media.target === "string" ? media.target : "media/";
  const leftoversDir = resolve(root, blobstore.root, deliveryPrefix, target);
  let read;
  try {
    read = await readdir(leftoversDir, { withFileTypes: true });
  } catch (thrown) {
    if (errorCode(thrown) === "ENOENT") return [];
    return [scanIncompleteFinding("media-export", "warning", leftoversDir, `the 5.x delivery-static media export directory "${leftoversDir}" could not be read (${errorText(thrown)}), so data/site-media-leftovers did not run`, "make the directory readable by the user running kestrel upgrade data, or correct the delivery-static prefix and media.target, then run data again")];
  }
  const entries = read.filter((e) => !(e.isDirectory() && mediaIds.has(e.name)));
  if (entries.length === 0) return [];
  const names = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
  const shown = names.slice(0, LEFTOVER_NAMES_SHOWN).join(", ") + (names.length > LEFTOVER_NAMES_SHOWN ? ` and ${names.length - LEFTOVER_NAMES_SHOWN} more` : "");
  return [
    {
      id: "data/site-media-leftovers",
      rule: "data/site-media-leftovers",
      severity: "warning",
      tier: "data",
      where: { path: leftoversDir },
      message: `${entries.length} entr${entries.length === 1 ? "y" : "ies"} under "${leftoversDir}", the 5.x delivery-static media export directory, that are not the public copy of a media item: ${shown}`,
      suggestion: "media.syncPublic writes the public copy of each item under <id>/ in this directory, and removes the files exactly one folder deep (<folder>/<file>) because its own copies go there, so links to those stop working with its first run; a file directly in this directory and anything in a deeper folder stays. Republish every page that might still link one of these entries, then delete what is left of these entries; keep the <id>/ directories",
      fix: { kind: "manual" },
      docs: upgradingDocs("data-site-media-leftovers"),
    },
  ];
}

const TMP_SUFFIX = ".kestrel-tmp";
const TMP_SUFFIX_SCAN_LIMIT = 20_000;
const TMP_SUFFIX_MAX_DEPTH = 8;

interface TmpSuffixScan {
  visited: number;
  found: string[];
  unreadable: Array<{ path: string; cause: string }>;
}

async function collectTmpSuffixedFiles(dir: string, depth: number, scan: TmpSuffixScan): Promise<void> {
  if (depth > TMP_SUFFIX_MAX_DEPTH || scan.visited > TMP_SUFFIX_SCAN_LIMIT) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (thrown) {
    scan.unreadable.push({ path: dir, cause: errorText(thrown) });
    return;
  }
  for (const entry of entries) {
    scan.visited++;
    if (scan.visited > TMP_SUFFIX_SCAN_LIMIT) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await collectTmpSuffixedFiles(full, depth + 1, scan);
    else if (entry.name.endsWith(TMP_SUFFIX)) scan.found.push(full);
  }
}

async function blobstoreTmpSuffixFindings(storeRoot: string): Promise<Finding[]> {
  const scan: TmpSuffixScan = { visited: 0, found: [], unreadable: [] };
  await collectTmpSuffixedFiles(storeRoot, 0, scan);
  const findings: Finding[] = [];
  if (scan.found.length > 0) {
    findings.push({
      id: "data/blobstore-tmp-suffix",
      rule: "data/blobstore-tmp-suffix",
      severity: "info",
      tier: "data",
      where: { path: storeRoot },
      message: `${scan.found.length} stored key(s) already end in "${TMP_SUFFIX}" (first: "${scan.found[0]}")`,
      suggestion: "rename these keys by hand if they are meant to stay readable; 6.0.0 treats this suffix as its own atomic-write temp file and skips it",
      fix: { kind: "none" },
      docs: upgradingDocs("data-blobstore-tmp-suffix"),
    });
  }
  const [first] = scan.unreadable;
  if (first !== undefined) {
    const n = scan.unreadable.length;
    findings.push(scanIncompleteFinding("subdirectories", "info", storeRoot, `${n} director${n === 1 ? "y" : "ies"} below the blobstore-filesystem root "${storeRoot}" could not be read, so data/blobstore-tmp-suffix did not look inside ${n === 1 ? "it" : "them"} (first: ${first.cause})`, "make the blob store readable by the user running kestrel upgrade data, then run data again"));
  }
  return findings;
}

async function blobstoreFindings(root: string, configs: ModuleConfigs, mediaIds: ReadonlySet<string>): Promise<Finding[]> {
  const blobstore = blobstoreFilesystemConfig(configs);
  if (blobstore === undefined) return [];
  const deliveryConfig = configs.configs.get("delivery-static");
  const storeRoot = resolve(root, blobstore.root);
  try {
    await readdir(storeRoot);
  } catch (thrown) {
    const skipped = [...(isRecord(deliveryConfig) ? ["data/site-media-leftovers"] : []), "data/blobstore-tmp-suffix"].join(" and ");
    if (errorCode(thrown) === "ENOENT") {
      return [scanIncompleteFinding("root", "info", storeRoot, `the blobstore-filesystem root "${storeRoot}" does not exist, so ${skipped} did not run`, "if the blob store lives elsewhere, run data where the blobstore-filesystem root resolves to it; a project that never stored a blob has nothing to check")];
    }
    return [scanIncompleteFinding("root", "warning", storeRoot, `the blobstore-filesystem root "${storeRoot}" could not be read (${errorText(thrown)}), so ${skipped} did not run`, "make the blob store readable by the user running kestrel upgrade data, or correct the blobstore-filesystem root, then run data again")];
  }
  const [leftovers, tmpSuffix] = await Promise.all([isRecord(deliveryConfig) ? siteMediaLeftoversFindings(root, blobstore, deliveryConfig, mediaIds) : Promise.resolve([]), blobstoreTmpSuffixFindings(storeRoot)]);
  return [...leftovers, ...tmpSuffix];
}

/** Copies `dbFile` (and any `-wal`/`-shm` siblings), verifies the copy with `PRAGMA quick_check`, then reads it through the project's own persistence-sqlite; the given file is never opened after the copy. The copy directory is always removed before returning, whether the step succeeds or refuses. */
export async function runDataStep(dbFile: string, root: string, plugins: readonly UpgradePlugin[] = [], isComplete = false): Promise<DataStepResult> {
  const dir = await mkdtemp(join(tmpdir(), "kestrel-upgrade-data-"));
  trackTempDir(dir);
  try {
    let copy: string;
    try {
      copy = await copyWithSiblings(dbFile, dir);
    } catch (err) {
      return { exitCode: 2, error: `cannot copy "${dbFile}", so nothing was checked: ${errorText(err)}${spaceHint(err, copySpaceHint())}` };
    }
    const checked = quickCheck(copy);
    if (!checked.ok && checked.unreadable) return { exitCode: 2, error: `the copy of "${dbFile}" could not be opened (${checked.reason}), so nothing was checked\nhint: ${copySpaceHint()}` };
    if (!checked.ok) return { exitCode: 2, error: `the copy of "${dbFile}" did not pass PRAGMA quick_check (${checked.reason}), so nothing was checked\nhint: ${CONSISTENT_COPY_HINT}` };
    const mod = await loadProjectPersistenceSqlite(root);
    if (mod === undefined) return { exitCode: 2, error: "the project's own @michaelthielemann/kestrel-persistence-sqlite could not be resolved from it, so nothing was checked\nhint: install the project's dependencies first" };
    const db = mod.createPersistenceSqlite({ file: copy, incompatibleColumns: "warn" }, { logger: silentLogger });
    let queued: { findings: Finding[]; error?: string };
    let counts: Record<string, Record<string, number | null>>;
    let reservedFields: Record<string, Record<string, number | null>>;
    let columns: Finding[];
    let mediaLayout: Finding[];
    let dataModelIssues: Finding[];
    let fromPlugin: Finding[];
    let translationSlugs: Finding[];
    let redirectRules: Finding[];
    let undelivered: Finding[];
    let mediaIds: Set<string>;
    let configs: ModuleConfigs;
    try {
      queued = await queueFindings(db);
      if (queued.error !== undefined) return { exitCode: 2, error: queued.error };
      const { plugin, issues: detectIssues } = await detectPlugin(plugins, root);
      configs = await loadModuleConfigs(root, plugin);
      const { model: contentModel, issues } = await activeDataModel(root, configs, plugin);
      dataModelIssues = [...loadIssuesAsFindings(detectIssues), ...(configs.problem === undefined ? [] : [configLoadFailedFinding(configs.problem, plugin)]), ...issues];
      counts = contentModel === undefined ? {} : await underscoreFieldCounts(copy, db, contentModel);
      reservedFields = contentModel === undefined ? {} : await reservedFieldCounts(copy, db, contentModel);
      columns = [...jsonBodyLimitFindings(copy, contentModel, configs.bodyLimits), ...slugLengthFindings(copy, contentModel), ...notAReferenceFindings(copy, contentModel), ...mediaLengthFindings(copy), ...columnTypeFindings(copy, contentModel), ...unstorableCharacterFindings(copy, contentModel), ...uncleanHtmlFindings(copy, root, configs.configs.get("validate-jsonschema"), contentModel, isComplete), ...accountFindings(copy)];
      mediaLayout = await storageFindings(root, copy, db, plugins, configs);
      translationSlugs = await translationSlugFindings(db, contentModel);
      redirectRules = await redirectReservedPathFindings(db, configs.configs.get("redirects-default"));
      undelivered = undeliveredOutputFindings(copy, configs.configs.get("delivery-static"), contentModel);
      fromPlugin = await pluginDataFindings(db, root, plugin, contentModel);
      mediaIds = await mediaIdsOf(db);
    } finally {
      db.close();
    }
    const blobs = await blobstoreFindings(root, configs, mediaIds);
    const findings = [...queued.findings, ...underscoreFieldFindings(counts), ...reservedFieldFindings(reservedFields), ...columns, ...mediaLayout, ...translationSlugs, ...redirectRules, ...undelivered, ...blobs, ...dataModelIssues, ...fromPlugin];
    const report: UpgradeReport = {
      schema: 1,
      tool: { name: "kestrel-upgrade", version: toolVersion() },
      target: "6.0.0",
      project: { root, kind: "data", installed: {} },
      tiers: { source: "not-run", load: "not-run", boot: "not-run", data: "done" },
      summary: summarize(findings),
      findings,
      underscoreFields: counts,
    };
    const exitCode = findings.some((f) => f.severity === "error") ? 1 : 0;
    return { exitCode, report };
  } finally {
    untrackTempDir(dir);
    await rm(dir, { recursive: true, force: true });
  }
}
