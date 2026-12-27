import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { blockFieldProblem } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import { unreadReport } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import { DATA_DIRECTORY } from "./data-format.ts";
import { checkMediaProviders } from "./datamedia.ts";
import { declaredContent, PUBLISH_AGAIN } from "./declared.ts";
import { planData } from "./dataplan.ts";
import { planSearch } from "./searchplan.ts";
import { validateLlmsConfig } from "./llms.ts";
import { normalizeSiteUrl } from "./site-url.ts";
import { createState, type Env } from "./runtime.ts";
import type { Config, DeliveryDeps, StateRow, StatusRow } from "./types.ts";
import { CHANGES, DEPENDENCIES, DEPENDENCY_SETS, ORPHANS, STATE, STATUS } from "./constants.ts";

function currentSite(site: DeliveryDeps["site"]): Site {
  const { pathsCurrent } = site;
  if (pathsCurrent === undefined) return site;
  return {
    resolve: (type, path, options) => site.resolve(type, path, options),
    pathOf: (type, document, options) => site.pathOf(type, document, options),
    async resolveLinks(type, document, options) {
      const current = await pathsCurrent();
      return isErr(current) ? current : site.resolveLinks(type, document, options);
    },
  };
}

export async function prepareEnv(config: Config, deps: DeliveryDeps, now: () => number): Promise<Env> {
  const { site, renderer, blobs, db, logger } = deps;
  const content = declaredContent(deps.content, deps.completeness, {
    hiddenIn: (type) => (Object.hasOwn(config.types, type) ? config.types[type]?.omitHiddenBlocks : undefined),
    seoField: config.llms.seoField,
  });
  const dependencies = config.dependencies;
  const model = content.model();
  const locales = model.locales ?? [];
  for (const [type, tc] of Object.entries(config.types)) {
    const fields = model.types[type]?.fields;
    if (!fields) throw new Error(`delivery/static: unknown content type "${type}"`);
    for (const f of [tc.slugField, tc.statusField])
      if (!(f in fields)) throw new Error(`delivery/static: field "${f}" does not exist on "${type}"`);
    for (const f of tc.omitHiddenBlocks ?? []) {
      const problem = blockFieldProblem(model, type, f);
      if (problem !== null) throw new Error(`delivery/static: types.${type}.omitHiddenBlocks: ${problem}`);
    }
  }
  const supported = new Set(renderer.formats());
  for (const f of config.formats)
    if (!supported.has(f))
      throw new Error(
        `delivery/static: renderer does not support format "${f}" (has ${[...supported].join(", ") || "none"})`,
      );
  validateLlmsConfig(config.llms, model, config.formats);
  const data = planData(config, model);
  const searchCollections = planSearch(config, model, data);
  const providers = { media: deps.media, mediaView: deps.mediaView, images: deps.images };
  await checkMediaProviders(data, providers, locales.length > 0 ? locales : [""]);
  if (config.search.enabled && !config.formats.includes("html"))
    throw new Error('delivery/static: search.enabled needs "html" in formats');
  if (dependencies.render === "events" && deps.events === undefined)
    throw new Error('delivery/static: dependencies.render "events" needs an events@1 provider');
  const events = deps.events;
  const siteUrl = config.siteUrl === undefined ? undefined : normalizeSiteUrl(config.siteUrl);
  if (siteUrl === undefined && config.sitemap)
    logWarn(
      logger,
      "delivery/static: no siteUrl is set, so no sitemap.xml is written and llms.txt lists paths instead of URLs",
    );
  const nodeEnv = "nodeEnv" in deps ? deps.nodeEnv : process.env.NODE_ENV;
  const robots =
    config.robots === false
      ? null
      : {
          policy: config.robots.policy ?? (nodeEnv === "production" ? "allow" : "disallow"),
          extra: config.robots.extra,
        };
  if (config.robots !== false && config.robots.policy === undefined)
    logWarn(
      logger,
      `delivery/static: robots.policy is not set, robots.txt uses "${robots?.policy}" because NODE_ENV is ${nodeEnv === undefined ? "not set" : JSON.stringify(nodeEnv)}`,
    );
  const basePath = siteUrl === undefined ? "" : new URL(siteUrl).pathname.replace(/(?<!\/)\/+$/, "");
  if (robots !== null && basePath !== "")
    logWarn(
      logger,
      `delivery/static: siteUrl has the base path ${basePath}, so robots.txt is served at ${siteUrl}/robots.txt, where crawlers do not look; serve a robots.txt at the root of the host`,
    );

  for (const path of basePath === "" ? [] : config.unlistedPaths) {
    if (path === basePath || path.startsWith(`${basePath}/`))
      logWarn(
        logger,
        `delivery/static: unlistedPaths: ${JSON.stringify(path)} starts with ${basePath}, the base path of siteUrl, which is not part of a delivered path; unless a page is delivered below ${siteUrl}${basePath}, write ${JSON.stringify(path.slice(basePath.length) || "/<folder>")}`,
      );
  }

  const prepared = [
    await db.ensureCollection(
      STATUS,
      {
        type: "string",
        docId: "string",
        locale: "string",
        state: "string",
        path: "string",
        writtenKeys: "json",
        writtenHashes: "json",
        error: "string",
        errorReason: "string",
        failedPath: "string",
        failedAsset: "string",
        withheld: "json",
        publishedAt: "number",
        updatedAt: "number",
        sourceUpdatedAt: "number",
        sourceRowVersion: "number",
        version: "number",
        depSet: "string",
        depCount: "number",
        staleAt: "number",
        staleToken: "string",
        staleRetryAt: "number",
        staleAttempts: "number",
        staleError: "string",
        staleReason: "string",
        claimedBy: "string",
        claimedAt: "number",
        pendingRemoval: "json",
        removeAt: "number",
      },
      { indexes: [["type", "docId"]] },
    ),
    await db.ensureCollection(DEPENDENCIES, {
      type: "string",
      docId: "string",
      locale: "string",
      output: "string",
      kind: "string",
      depType: "string",
      depId: "string",
      depLocale: "string",
      filter: "json",
      rules: "json",
      path: "string",
    }),
    await db.ensureCollection(DEPENDENCY_SETS, {
      output: "string",
      keys: "json",
      createdAt: "number",
      state: "string",
      replaces: "string",
    }),
    await db.ensureCollection(STATE, { value: "string", seq: "number", updatedAt: "number" }),
    await db.ensureCollection(CHANGES, { type: "string", ids: "json" }),
  ];
  for (const p of prepared)
    if (isErr(p)) throw new Error(`delivery/static: cannot prepare its collections: ${p.error.message}`);
  const versioned = await db.updateMany<StatusRow>(STATUS, { version: null }, { version: 0 });
  if (isErr(versioned))
    throw new Error(`delivery/static: cannot give older status rows a version: ${versioned.error.message}`);
  const heldOutputs = await db.count(STATUS, {});
  if (isErr(heldOutputs))
    throw new Error(`delivery/static: cannot count its status rows: ${heldOutputs.error.message}`);
  if (heldOutputs.value === 0) {
    const fresh = await db.createOne<StateRow>(STATE, {
      id: ORPHANS,
      value: JSON.stringify({ at: now(), removed: 0 }),
      seq: null,
      updatedAt: now(),
    });
    if (isErr(fresh) && fresh.error.code !== "CONFLICT")
      throw new Error(
        `delivery/static: cannot record that a new database has no orphaned output files: ${fresh.error.message}`,
      );
  }
  if (config.orphanScanSeconds !== null && !config.prefix.endsWith("/")) {
    logger.info(
      'delivery/static: the scan for orphaned output files is off because prefix does not end in /; set a prefix such as "site/" to turn it on, or orphanScanSeconds: null to silence this',
    );
  }

  const dataRoot = `/${DATA_DIRECTORY.slice(0, -1)}`;
  return {
    config:
      data.size === 0 || config.reservedPaths.includes(dataRoot)
        ? config
        : { ...config, reservedPaths: [...config.reservedPaths, dataRoot] },
    content,
    site: currentSite(site),
    renderer,
    blobs,
    db,
    logger,
    events,
    ...providers,
    now,
    dependencies,
    model,
    locales,
    siteUrl,
    robots,
    startedAt: now(),
    claimTtlMs: dependencies.claimTtlSeconds * 1000,
    sharedStore: deps.sharedStore === true,
    deliveredTypes: Object.keys(config.types),
    deliveredLocales: locales.length > 0 ? [...locales] : [""],
    data,
    searchCollections,
    uploadedAssets: new Set<string>(),
    warnedUnread: new Set<string>(),
    leftOut: unreadReport(logger, "delivery/static", PUBLISH_AGAIN),
    state: createState(),
  };
}
