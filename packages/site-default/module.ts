import { z } from "zod";
import { CONTENT, type ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import {
  ADDS_TO_TRANSLATION,
  BREAK_ADDRESSES,
  consentCount,
  consentSchema,
  DELETE_REFUSAL_IDS,
  missingTranslationAnswers,
  translationOf,
  deletePipelineSteps,
  type DeletePipelineRuns,
  type DeleteRefusal,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { documentSchema, SLUG_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { ownedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.owned";
import { SITE, type SiteRules } from "@michaelthielemann/kestrel-contracts/site";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { KestrelBootError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { createSiteDefault, type SiteDefault } from "./impl.ts";
import type { AddressLoss } from "./blockers.ts";
import { createSitePaths, type IndexOptions, type PathPreview, type RebuildPlan, type SitePaths } from "./paths.ts";
import type { ImportPathCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { PATHS_MOVED, routesConfig, splitTail, type RoutesConfig } from "./routes.ts";
import { COLLECTIONS, reachablePath } from "./table.ts";
import { checkPathWiring, checkRoutedModel, missingPathRefusals, restoresWithoutAddress } from "./wiring.ts";
import type { TranslationBlockers } from "./translationRemoval.ts";
import { progressText } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { unreadableDepth } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { isKept, refusedKept, WITHHELD_NOTICE } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type {} from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { checkLeftOutOrder, hiddenBlockFields, omitHiddenBlocksFromResult } from "./hidden-blocks.ts";
import { SITE_INSTANCE_STATE } from "./instanceState.ts";
import { hidesAddress, namedFor, shownConflicts, shownPreview, shownTree, withoutAddress } from "./shown.ts";
import type { SiteReason } from "./reasons.ts";
export { SITE_REASONS, type SiteReason } from "./reasons.ts";
export { SITE_INSTANCE_STATE } from "./instanceState.ts";

const routeSchema = z
  .object({
    slugField: z.string().min(1).default("slug"),
    home: z.string().min(1).optional(),
    liveWhen: z.record(z.string(), z.unknown()).default({}),
    labelField: z.string().min(1).default("title"),
    parentField: z.string().min(1).optional(),
    mount: z.literal(true).optional(),
    requireTranslatedFields: z.boolean().default(true),
  })
  .strict();

export const configSchema = z
  .object({
    routes: z.record(z.string(), routeSchema).meta({ keys: "names" }).default({}),
    prefixPrimary: z.boolean().default(false),
    reservedPaths: z.array(z.string().regex(/^(\/[A-Za-z0-9._-]+)+$/)).default([]),
    mounts: z
      .object({ type: z.string().min(1), field: z.string().min(1) })
      .strict()
      .optional(),
    mountTarget: z.string().min(1).default("pages"),
    maxDepth: z.number().int().positive().default(16),
    maxCascade: z.number().int().positive().default(1000),
  })
  .strict();

const RULE_KEYS = new Set(["home", "slugField", "fallback", "prefixPrimary"]);

function siteRules(fixed: Record<string, unknown>): SiteRules {
  const rules: SiteRules = {
    fallback: fixed.fallback === true,
    prefixPrimary: fixed.prefixPrimary === true,
    filter: Object.fromEntries(Object.entries(fixed).filter(([k]) => !RULE_KEYS.has(k))),
  };
  if (typeof fixed.home === "string") rules.home = fixed.home;
  if (typeof fixed.slugField === "string") rules.slugField = fixed.slugField;
  return rules;
}

function importPathOf(preview: PathPreview): ImportPathCheck {
  const code = preview.reasonDetail?.code;
  if (code === "parentWithoutSlug" || code === "parentMissing") return { path: null, conflict: null };
  if (preview.conflict !== null) return { path: preview.path, conflict: { reason: "taken", id: preview.conflict.id } };
  return { path: preview.path, conflict: code === "reserved" || code === "locale" ? { reason: code } : null };
}

function routedPaths(site: SiteDefault, step: string, type?: string): SitePaths {
  const paths = site.paths;
  if (!paths) throw new Error(`site/default: ${step} needs "routes" in the site/default config`);
  if (type !== undefined && !paths.route(type))
    throw new Error(`site/default: ${step}:${type} needs "${type}" in routes`);
  return paths;
}

function refusedPath(ctx: Context, type: string, paths: SitePaths, error: KestrelError): KestrelError {
  const refusals: unknown = error.details?.fields;
  const route = paths.route(type);
  const byLabel = shownConflicts(error, namedFor(ctx.keptFields, type, route));
  const shown = route !== undefined && hidesAddress(ctx.keptFields, route) ? withoutAddress(byLabel) : byLabel;
  const named = Array.isArray(refusals)
    ? refusals.flatMap((refusal: unknown) =>
        isRecord(refusal) && typeof refusal.field === "string" ? [refusal.field] : [],
      )
    : [];
  if (named.length === 0) return shown;
  return refusedKept(ctx, type, route === undefined ? named : [...named, route.slugField], error.message) ?? shown;
}

type Instance = SiteDefault & { deletePipelineRuns?: DeletePipelineRuns };

const indexSpec = (type: string): string => `site.indexPath:${type}`;

function pathRefusals(type: string, mountsType: string, { children, mounted, exceeds }: AddressLoss): DeleteRefusal[] {
  const step = indexSpec(type);
  const consent = BREAK_ADDRESSES;
  return [
    ...children.map((id) => ({ reason: "child" satisfies SiteReason, step, type, id, consent })),
    ...mounted.map((collection) => ({
      reason: "mount" satisfies SiteReason,
      step,
      type: mountsType,
      collection,
      consent,
    })),
    ...(exceeds === undefined ? [] : [{ reason: "cascadeTooLarge" satisfies SiteReason, step, type, ...exceeds }]),
  ];
}

function translationPathRefusals(
  type: string,
  id: string,
  locale: string,
  { ownSlugMissing, translationIncomplete, parent, unusable, losing }: TranslationBlockers,
): DeleteRefusal[] {
  const step = indexSpec(type);
  return [
    ...(ownSlugMissing ? [{ reason: "ownSlugMissing", step, type, id, locale }] : []),
    ...(translationIncomplete ? [{ reason: "translationIncomplete", step, type, id, locale }] : []),
    ...(parent === null ? [] : [{ reason: parent, step, type, id, locale }]),
    ...[...unusable, ...losing.map((group) => ({ reason: "publishedBelowLosePath", ...group }))].map((group) => ({
      reason: group.reason,
      step,
      type: group.type,
      locale: group.locale,
      count: group.ids.length,
      ids: group.ids.slice(0, DELETE_REFUSAL_IDS),
    })),
  ];
}

function indexOptions(ctx: Context, origin: "import" | "revision" | undefined): Result<IndexOptions, KestrelError> {
  const agreed = consentCount(ctx.query[BREAK_ADDRESSES]);
  if (agreed === "malformed")
    return ctx.fail("VALIDATION", `site/default: ${BREAK_ADDRESSES} is not a whole number`, {
      parameter: BREAK_ADDRESSES,
    });
  const fromTrash = ctx.unofferedRestore !== undefined;
  return ok({
    ...(agreed === undefined ? {} : { breakAddresses: agreed }),
    mayHang: fromTrash || origin === "revision" || ctx.acceptsBroken === true,
    unbounded: fromTrash,
  });
}

function indexArgument(arg: string): { type: string; origin?: "import" | "revision" } {
  const { target: type, raw } = parseStepArgument(arg);
  const { origin, ...others } = raw;
  if (Object.keys(others).length > 0 || (origin !== undefined && origin !== "import" && origin !== "revision"))
    throw new KestrelBootError(
      "site/default",
      `site.indexPath:${arg}: the argument after the type is origin=import or origin=revision`,
      "step-argument",
    );
  return origin === undefined ? { type } : { type, origin };
}

const DOCUMENT_REF_SCHEMA = {
  type: "object",
  properties: { type: { type: "string" }, id: { type: "string" } },
  required: ["type", "id"],
};
const MISSING_ABOVE = {
  anyOf: [DOCUMENT_REF_SCHEMA, { type: "null" }],
  description:
    "the page the address hangs on, a parent, a mount page or one above it, that is not stored, so there is no address; null when all are there",
};
const LOSING = {
  type: "integer",
  minimum: 0,
  description: `how many documents lose their address with the delete; the number ${BREAK_ADDRESSES} has to name`,
};

const PATHS_SCHEMA = {
  type: "object",
  additionalProperties: { type: ["string", "null"] },
  description:
    "public path per locale; null where the document is not reachable (site.attachPaths without ?reachable: not valid)",
};
const UNAVAILABLE_OR_BUILDING =
  "the store is unavailable, the stored paths are being replaced after a change of the configuration (`details.reason` `site-paths-building`), or a process with other routes stored them (`site-routes-differ`)";
const MOVES_SUMMARY = "patches the in-memory path table from the committed rows and raises site.pathsMoved";
const CONFLICT_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string" },
    locale: { type: "string" },
    type: { type: "string" },
    id: { type: "string" },
    label: { type: "string" },
  },
  required: ["path", "locale", "type", "id", "label"],
};

function describeSite(site: Instance) {
  const model = site.model();
  const typeOf = (arg: string): string => arg.split("?")[0] ?? arg;
  const routed = (arg: string): boolean => site.paths?.route(typeOf(arg)) !== undefined;

  return {
    resolve: (arg: string) => {
      const output = documentSchema(model, typeOf(arg), { siteFields: true });
      const properties = isRecord(output.properties) ? output.properties : {};
      return {
        effect: "read" as const,
        summary: `Resolve a site path to a ${typeOf(arg)} document${arg.includes("prefixPrimary=true") ? " (every locale prefixed)" : " (default locale unprefixed)"}`,
        reads: ["params.path"],
        writes: ["result"],
        output: routed(arg) ? { ...output, properties: { ...properties, _paths: PATHS_SCHEMA } } : output,
        errors: { 404: "no page at this path" },
      };
    },
    resolveLinks: (arg: string) => ({
      effect: "read" as const,
      summary: `Replace internal kestrel:<type>:<id> references in the ${typeOf(arg)} document with public paths (_links map added)`,
      reads: ["result"],
      writes: ["result"],
      query: { locale: { type: "string" } },
      extendsOutput: {
        type: "object",
        properties: {
          _links: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { path: { type: "string" }, locale: { type: "string" }, broken: { type: "boolean" } },
              required: [],
            },
            description:
              "internal references by target id after site.resolveLinks; absent when the document has no internal references to resolve",
          },
        },
        required: [],
      },
    }),
    refusals: (arg: string) => {
      const { target: type, raw } = parseStepArgument(arg);
      return {
        effect: "read" as const,
        summary: `Add what site.indexPath of ${raw.deletedBy ?? "the pipeline ?deletedBy names"} refuses over, a child page, a mounted collection or more paths than maxCascade, to result.refusals of the ${type} referrers, and how many documents lose their address with the delete as result.losingAddress; a result without refusals stays without`,
        reads: ["params.id?", "result.referrers", "result.refusals?"],
        writes: ["result.refusals?", "result.losingAddress?"],
        extendsOutput: {
          type: "object",
          properties: {
            losingAddress: {
              anyOf: [LOSING, { type: "object", additionalProperties: LOSING }],
              description: "one number, or one per id when the referrers are listed per id",
            },
          },
          required: [],
        },
        errors: { 503: "the store is unavailable" },
        atomicSafe: true,
      };
    },
    translationRefusals: (arg: string) => {
      const { target: type, raw } = parseStepArgument(arg);
      return {
        effect: "read" as const,
        summary: `Add to result.translation what site.indexPath of ${raw.deletedBy ?? "the pipeline ?deletedBy names"} refuses once that ${type} translation is gone: published pages below without a path, a published default locale without a slug, a published locale without its required translated fields, a refused parent, or a path that cannot be used`,
        reads: ["params.id?", "result.translation?"],
        writes: [ADDS_TO_TRANSLATION],
        extendsOutput: { type: "object", properties: {}, required: [] },
        errors: { 503: "the store is unavailable" },
        atomicSafe: true,
      };
    },
    indexPath: (arg: string) => ({
      effect: "write" as const,
      summary: `Recompute the public paths of the saved ${arg} (result.id, else params.id) and of every document whose path depends on it; last step of the write's atomic group. A delete needs ${BREAK_ADDRESSES} for the documents that lose their address with it; a document from the trash gives them back`,
      reads: [
        "result.id?",
        "params.id?",
        "params.locale?",
        "payload.locale?",
        "unofferedRestore?",
        ...(indexArgument(arg).origin === "import" ? ["acceptsBroken?"] : []),
      ],
      writes: [],
      query: { locale: { type: "string" }, [BREAK_ADDRESSES]: consentSchema("may lose their address with a delete") },
      errors: {
        400: "the path is reserved or starts with a locale code, or the written locale is published without a slug of its own",
        409: `another document holds the path, or more documents lose their address with a delete than ${BREAK_ADDRESSES} agrees to (\`details.reason\` \`addressesLost\`)`,
        503: UNAVAILABLE_OR_BUILDING,
      },
      atomicSafe: true,
    }),
    announcePaths: {
      effect: "write" as const,
      summary: `After the write's atomic group: ${MOVES_SUMMARY}; never fails the run`,
      reads: [],
      writes: [],
    },
    resumePaths: {
      effect: "write" as const,
      summary: `Announce path changes a run left unannounced (${MOVES_SUMMARY}) and prune announced ones older than 7 days`,
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: { announced: { type: "integer" }, pruned: { type: "integer" } },
        required: ["announced", "pruned"],
      },
      errors: { 503: "the store is unavailable" },
    },
    planRebuild: {
      effect: "write" as const,
      summary:
        "Recompute every routed document's paths from content@1 outside any group (adds `rebuild` to the result); more than 1,000 changed paths are stored at once, in small groups, while saves of routed entries are refused",
      reads: [],
      writes: ["result.rebuild"],
      extendsOutput: { type: "object", properties: { rebuild: { type: "object" } }, required: ["rebuild"] },
      errors: { 503: UNAVAILABLE_OR_BUILDING },
    },
    applyRebuild: {
      effect: "write" as const,
      summary:
        "Write the planned paths that are not stored yet inside one atomic group; saves committed since the plan are recomputed there",
      reads: ["result.rebuild"],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          indexed: { type: "integer" },
          conflicts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                locale: { type: "string" },
                winner: { type: ["object", "null"] },
                losers: { type: "array", items: { type: "object" } },
                reason: { type: "string", enum: ["taken", "reserved", "locale"] },
                message: { type: "string" },
                segment: { type: "string" },
                reservedPath: { type: "string" },
              },
              required: ["path", "locale", "winner", "losers", "reason"],
            },
          },
        },
        required: ["indexed", "conflicts"],
      },
      errors: {
        503: `${UNAVAILABLE_OR_BUILDING}, or more than 500 entries were saved since the plan (\`rebuild-outdated\`)`,
      },
      atomicSafe: true,
    },
    indexMounts: {
      effect: "write" as const,
      summary:
        "Validate the stored mount assignment and move every document of each collection whose mount page changed; last step of the settings write's atomic group",
      reads: [],
      writes: [],
      errors: {
        400: "an invalid assignment, or a change moving more than maxCascade paths",
        409: "a moved document's path is taken",
        503: UNAVAILABLE_OR_BUILDING,
      },
      atomicSafe: true,
    },
    readTree: (arg: string) => ({
      effect: "read" as const,
      summary: `Every ${arg} with its parent, label, valid paths and live state per locale`,
      reads: [],
      writes: ["result"],
      output: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            parent: { type: ["string", "null"] },
            label: { type: "string" },
            paths: PATHS_SCHEMA,
            live: {
              type: "object",
              additionalProperties: { type: "boolean" },
              description: "per locale: whether the document passes its route's liveWhen there",
            },
            missingAbove: MISSING_ABOVE,
          },
          required: ["id", "parent", "label", "paths", "live", "missingAbove"],
        },
      },
      errors: { 503: "the store is unavailable" },
    }),
    route: (arg: string) => ({
      effect: "read" as const,
      summary: `End the run with { route: { type } } when params.path is reachable and belongs to a routed collection other than ${typeOf(arg)}; pass through otherwise`,
      reads: ["params.path"],
      writes: ["result?"],
      terminalOutput: {
        type: "object",
        properties: {
          route: {
            type: "object",
            properties: { type: { type: "string" } },
            required: ["type"],
            additionalProperties: false,
          },
        },
        required: ["route"],
        additionalProperties: false,
      },
    }),
    previewPath: (arg: string) => ({
      effect: "read" as const,
      summary: `The public path a ${arg} would get for payload { id?, locale?, slug, parent? }, whether it is reachable and what keeps the path from being served; writes nothing`,
      reads: [],
      writes: ["result"],
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          locale: { type: "string" },
          slug: { type: "string", minLength: 1, maxLength: SLUG_MAX_LENGTH },
          parent: { type: ["string", "null"] },
        },
        required: ["slug"],
        additionalProperties: true,
      },
      output: {
        type: "object",
        properties: {
          path: { type: "string" },
          reachable: { type: "boolean" },
          reason: { type: ["string", "null"] },
          reasonDetail: {
            anyOf: [
              {
                type: "object",
                properties: {
                  code: { type: "string", enum: ["taken", "reserved", "locale", "parentWithoutSlug", "parentMissing"] },
                  segment: { type: "string" },
                  reservedPath: { type: "string" },
                },
                required: ["code"],
              },
              { type: "null" },
            ],
          },
          conflict: { anyOf: [CONFLICT_SCHEMA, { type: "null" }] },
          shadows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: { type: "string" },
                id: { type: "string" },
                label: { type: "string" },
                path: { type: "string" },
              },
              required: ["type", "id", "label", "path"],
            },
          },
          exposesParentSlug: {
            anyOf: [
              {
                type: "object",
                properties: { type: { type: "string" }, id: { type: "string" }, label: { type: "string" } },
                required: ["type", "id", "label"],
              },
              { type: "null" },
            ],
          },
          notice: WITHHELD_NOTICE,
        },
        required: ["path", "reachable", "reason", "conflict", "shadows", "exposesParentSlug"],
      },
      errors: { 400: "slug is missing", 503: "the store is unavailable" },
    }),
    planImport: (arg: string) => ({
      effect: "read" as const,
      summary: `The public path a ${arg} entry to import would get, from its slug, parent and locale as site.previewPath computes it, and what blocks it, written to importCheck.path; a taken, reserved or locale path also sets importCheck.status to conflict (reason path). Writes nothing else`,
      reads: ["params.id?", "importCheck?"],
      writes: ["importCheck"],
      input: { type: "object", additionalProperties: true },
      errors: { 503: "the store is unavailable" },
      atomicSafe: true,
    }),
    omitHiddenBlocks: (arg: string) => ({
      effect: "none" as const,
      summary: `Leave every hidden block (hidden: true) and its subtree out of ${parseStepArgument(arg).raw.field ?? "the named fields"} of the ${typeOf(arg)} result, one document or each item of a list; everything else passes through`,
      reads: ["result"],
      writes: ["result"],
      extendsItems: { type: "object", properties: {}, required: [] },
    }),
    attachPaths: (arg: string) => ({
      effect: "read" as const,
      summary: `Add _paths (locale → path) to the ${typeOf(arg)} result${arg.includes("reachable") ? ", reachable paths only" : ", every valid path including drafts, and _missingAbove, the page above that is not stored"}`,
      reads: ["result"],
      writes: ["result"],
      extendsItems: {
        type: "object",
        properties: { _paths: PATHS_SCHEMA, ...(arg.includes("reachable") ? {} : { _missingAbove: MISSING_ABOVE }) },
        required: ["_paths"],
      },
    }),
  };
}

const REPLACED_EXPECTED_MS = 60_000;

export default defineModule({
  name: "site/default",
  provides: [SITE],
  requires: [CONTENT],
  optional: [PERSISTENCE, EVENTS],
  instanceState: SITE_INSTANCE_STATE,
  emits: [PATHS_MOVED],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const content = deps.get(CONTENT);
    if (Object.keys(config.routes).length === 0) return createSiteDefault(content);
    const db = deps.find(PERSISTENCE);
    const events = deps.find(EVENTS);
    if (!db) throw new Error("site/default: routes need a persistence@2 provider to store the path index");
    if (!events) throw new Error("site/default: routes need an events@1 provider to raise site.pathsMoved");
    const routes: RoutesConfig = routesConfig({
      routes: Object.fromEntries(
        Object.entries(config.routes).map(([type, r]) => [
          type,
          {
            slugField: r.slugField,
            home: r.home ?? null,
            liveWhen: r.liveWhen,
            labelField: r.labelField,
            parentField: r.parentField ?? null,
            mount: r.mount === true,
            requireTranslatedFields: r.requireTranslatedFields,
          },
        ]),
      ),
      prefixPrimary: config.prefixPrimary,
      reservedPaths: config.reservedPaths,
      mounts: config.mounts ?? null,
      mountTarget: config.mountTarget,
      maxDepth: config.maxDepth,
      maxCascade: config.maxCascade,
    });
    checkRoutedModel(routes, content.model(), deps.logger);
    const view = maskedPersistence(db);
    const paths = await createSitePaths(routes, {
      content,
      db: ownedPersistence(view, "site/default", COLLECTIONS),
      events,
      logger: deps.logger,
      shared: view.exclusive === false,
      ...(deps.bootStartedAt === undefined ? {} : { bootedAt: deps.bootStartedAt }),
    });
    return createSiteDefault(content, paths);
  },

  health(site) {
    const building = site.paths?.building() ?? null;
    const comparing = site.paths?.comparing() ?? null;
    if (building === null && site.paths?.hasOtherRoutes() === true)
      return {
        ok: true,
        note: "this process runs with other routes than the one that stored the paths, so it refuses every save that would store one: finish the update, so that only processes with those routes run, or restart this process when it is the one to stay",
      };
    if (building === null && comparing !== null)
      return {
        ok: true,
        note: comparing.failed
          ? "the stored paths could not be compared with the entries, and the next attempt follows"
          : "the stored paths are being compared with the entries",
        progress: {
          what: "path index",
          done: 0,
          total: 0,
          checking: true,
          ...(comparing.failed ? { failed: true } : {}),
        },
      };
    const replacedFor = site.paths?.replacedFor() ?? null;
    if (building === null && replacedFor !== null && replacedFor >= REPLACED_EXPECTED_MS)
      return {
        ok: true,
        note: `the stored paths have been replaced by another process for ${Math.round(replacedFor / 1000)} s, so re-renders wait: that process still computes them, or it stopped before it was done; let it finish, and if it no longer runs, start it again or restart this one`,
      };
    if (building === null) return { ok: true };
    const { failed, ...progress } = building;
    return {
      ok: true,
      note: progressText("the path index", building),
      progress: { what: "path index", ...progress, ...(failed ? { failed } : {}) },
    };
  },

  teardown: (site) => site.paths?.end(),

  attach: (site, kestrel) => {
    const manifest = kestrel.describe();
    site.deletePipelineRuns = deletePipelineSteps(manifest, "site/default", [
      "site.refusals",
      "site.translationRefusals",
    ]);
    checkLeftOutOrder(manifest);
    if (site.paths) checkPathWiring(manifest, site.paths.config);
    const paths = site.paths;
    if (!paths) return;
    for (const warning of [
      ...missingPathRefusals(manifest, paths.config),
      ...restoresWithoutAddress(manifest, paths.config, site.model()),
    ])
      kestrel.warn?.(warning);
    const refusing = (deletedBy: string, removed: readonly string[]) =>
      removed.filter(
        (type) =>
          paths.config.routes[type] !== undefined && site.deletePipelineRuns?.(deletedBy, indexSpec(type)) === true,
      );
    for (const warning of missingTranslationAnswers(
      manifest,
      "site.translationRefusals",
      refusing,
      "translation-refusals-without-paths",
      "it does not say what site.indexPath keeps that pipeline from removing a translation for",
    ))
      kestrel.warn?.(warning);
  },

  steps: (site) => ({
    resolve: stepFactory((arg: string) => {
      const { target: type, fixed } = parseStepArgument(arg);
      const rules = siteRules(fixed);
      return async (ctx: Context) => {
        const path = ctx.params.path ?? "";
        const doc = await site.resolve(type, path, { rules });
        if (isErr(doc)) return ctx.fail(doc.error);
        if (!doc.value) return ctx.fail("NOT_FOUND", `no page at /${path}`);
        return ok({ ...ctx, result: doc.value });
      };
    }),
    resolveLinks: stepFactory((arg: string) => {
      const { target: type, fixed } = parseStepArgument(arg);
      const rules = siteRules(fixed);
      return async (ctx: Context) => {
        if (!ctx.result || typeof ctx.result !== "object")
          throw new Error(`site/default: resolveLinks step ran without a document in result`);
        const doc = boundaryCast<ContentDocument>(ctx.result, "json");
        const locale = doc._locale ?? ctx.params.locale ?? first(ctx.payload.locale);
        let resolved: Awaited<ReturnType<typeof site.resolveLinks>>;
        try {
          resolved = await site.resolveLinks(type, doc, { ...(locale === undefined ? {} : { locale }), rules });
        } catch (thrown) {
          return ctx.fail(unreadableDepth("site/default", type, doc, thrown));
        }
        if (isErr(resolved)) return ctx.fail(resolved.error);
        return ok({ ...ctx, result: resolved.value });
      };
    }),
    indexPath: stepFactory((arg: string) => {
      const { type, origin } = indexArgument(arg);
      const paths = routedPaths(site, "site.indexPath", type);
      return async (ctx: Context) => {
        const result = isRecord(ctx.result) ? ctx.result : {};
        const id = typeof result.id === "string" ? result.id : ctx.params.id;
        if (id === undefined || id === "")
          throw new Error(`site/default: site.indexPath:${type} found no document id in result.id or params.id`);
        const options = indexOptions(ctx, origin);
        if (isErr(options)) return options;
        const indexed = await paths.index(
          type,
          id,
          ctx.runId,
          ctx.params.locale ?? first(ctx.payload.locale),
          ctx.keptFields,
          options.value,
        );
        if (isErr(indexed)) return ctx.fail(refusedPath(ctx, type, paths, indexed.error));
        return ok(ctx);
      };
    }),
    refusals: stepFactory((arg: string) => {
      const {
        target: type,
        raw: { deletedBy },
      } = parseStepArgument(arg);
      const paths = routedPaths(site, "site.refusals", type);
      if (deletedBy === undefined) throw new Error(`site/default: site.refusals:${type} needs ?deletedBy=<pipeline>`);
      return async (ctx: Context) => {
        const result = ctx.result;
        if (!isRecord(result) || (!isRecord(result.referrers) && !Array.isArray(result.referrers)))
          throw new Error(`site/default: site.refusals:${type} ran without a referrer answer in result`);
        const refusals = result.refusals;
        if (refusals === undefined) return ok(ctx);
        const runs = site.deletePipelineRuns;
        if (runs === undefined) throw new Error("site/default: deletedBy is read in attach, which has not run");
        if (!runs(deletedBy, indexSpec(type))) return ok(ctx);
        const single = Array.isArray(result.referrers);
        const ids = single
          ? ctx.params.id === undefined
            ? []
            : [ctx.params.id]
          : Object.keys(boundaryCast<Record<string, unknown>>(result.referrers, "json"));
        const blockers = await paths.blockersOf(type, ids);
        if (isErr(blockers)) return ctx.fail(blockers.error);
        const mountsType = paths.config.mounts?.type ?? type;
        const lossOf = (id: string): AddressLoss => blockers.value.get(id) ?? { children: [], mounted: [], losing: 0 };
        const added = (id: string, existing: unknown): unknown[] => [
          ...(Array.isArray(existing) ? boundaryCast<unknown[]>(existing, "json") : []),
          ...pathRefusals(type, mountsType, lossOf(id)),
        ];
        const losingAddress = single
          ? lossOf(ids[0] ?? "").losing
          : Object.fromEntries(ids.map((id) => [id, lossOf(id).losing]));
        const merged = single
          ? added(ids[0] ?? "", refusals)
          : Object.fromEntries(
              ids.map((id) => [id, added(id, boundaryCast<Record<string, unknown>>(refusals, "json")[id])]),
            );
        return ok({ ...ctx, result: { ...result, refusals: merged, losingAddress } });
      };
    }),
    translationRefusals: stepFactory((arg: string) => {
      const {
        target: type,
        raw: { deletedBy },
      } = parseStepArgument(arg);
      const paths = routedPaths(site, "site.translationRefusals", type);
      if (deletedBy === undefined)
        throw new Error(`site/default: site.translationRefusals:${type} needs ?deletedBy=<pipeline>`);
      return async (ctx: Context) => {
        const translation = translationOf(ctx.result);
        const id = ctx.params.id;
        if (translation === undefined || id === undefined) return ok(ctx);
        const runs = site.deletePipelineRuns;
        if (runs === undefined) throw new Error("site/default: deletedBy is read in attach, which has not run");
        if (!runs(deletedBy, indexSpec(type))) return ok(ctx);
        const blockers = await paths.translationBlockers(type, id, translation.locale);
        if (isErr(blockers)) return ctx.fail(blockers.error);
        const refusals = [
          ...translation.refusals,
          ...translationPathRefusals(type, id, translation.locale, blockers.value),
        ];
        return ok({
          ...ctx,
          result: {
            ...boundaryCast<Record<string, unknown>>(ctx.result, "json"),
            translation: { ...translation, refusals },
          },
        });
      };
    }),
    announcePaths: async (ctx: Context) => {
      await routedPaths(site, "site.announcePaths").announce(ctx.runId);
      return ok(ctx);
    },
    resumePaths: async (ctx: Context) => {
      const resumed = await routedPaths(site, "site.resumePaths").resume();
      if (isErr(resumed)) return ctx.fail(resumed.error);
      return ok({ ...ctx, result: resumed.value });
    },
    planRebuild: async (ctx: Context) => {
      const planned = await routedPaths(site, "site.planRebuild").planRebuild();
      if (isErr(planned)) return ctx.fail(planned.error);
      return ok({ ...ctx, result: { ...(isRecord(ctx.result) ? ctx.result : {}), rebuild: planned.value } });
    },
    applyRebuild: async (ctx: Context) => {
      const plan = isRecord(ctx.result) ? ctx.result.rebuild : undefined;
      if (!isRecord(plan))
        throw new Error("site/default: site.applyRebuild ran without a plan from site.planRebuild in result.rebuild");
      const applied = await routedPaths(site, "site.applyRebuild").applyRebuild(
        boundaryCast<RebuildPlan>(plan, "host"),
        ctx.runId,
      );
      if (isErr(applied)) return ctx.fail(applied.error);
      return ok({ ...ctx, result: applied.value });
    },
    indexMounts: async (ctx: Context) => {
      const paths = routedPaths(site, "site.indexMounts");
      const indexed = await paths.indexMounts(ctx.runId);
      if (isErr(indexed))
        return ctx.fail(refusedPath(ctx, paths.config.mounts?.type ?? "mounts", paths, indexed.error));
      return ok(ctx);
    },
    readTree: stepFactory((type: string) => {
      const paths = routedPaths(site, "site.readTree", type);
      if (paths.route(type)?.parentField === null)
        throw new Error(`site/default: site.readTree:${type} needs routes.${type}.parentField`);
      const route = paths.route(type);
      return async (ctx: Context) => {
        const tree = await paths.tree(type);
        if (isErr(tree)) return ctx.fail(tree.error);
        return ok({ ...ctx, result: route === undefined ? tree.value : shownTree(ctx.keptFields, route, tree.value) });
      };
    }),
    route: stepFactory((arg: string) => {
      const { target: type, fixed } = parseStepArgument(arg);
      const paths = routedPaths(site, "site.route", type);
      const prefixPrimary = fixed.prefixPrimary === true;
      return async (ctx: Context) => {
        const model = site.model();
        const split = splitTail(ctx.params.path ?? "", model.locales ?? [], model.defaultLocale ?? "", prefixPrimary);
        if (!split) return ok(ctx);
        const claim = paths.table.claim(split.locale, split.tail);
        const reachable = [claim.strong, ...claim.weak].find(
          (row) => row !== undefined && reachablePath(paths.format, row) !== null,
        );
        if (reachable && reachable.type !== type && paths.route(reachable.type))
          return ctx.done({ route: { type: reachable.type } });
        return ok(ctx);
      };
    }),
    previewPath: stepFactory((type: string) => {
      const paths = routedPaths(site, "site.previewPath", type);
      const route = paths.route(type);
      return async (ctx: Context) => {
        const slug = first(ctx.payload.slug);
        if (typeof slug !== "string" || slug === "") return ctx.fail("VALIDATION", "site.previewPath: slug is missing");
        const id = first(ctx.payload.id);
        const locale = first(ctx.payload.locale);
        const parent: unknown = ctx.payload.parent;
        const preview = await paths.preview(type, {
          slug,
          ...(typeof id === "string" && id !== "" ? { id } : {}),
          ...(typeof locale === "string" && locale !== "" ? { locale } : {}),
          ...(parent === null || (typeof parent === "string" && parent !== "") ? { parent } : {}),
        });
        if (isErr(preview)) return ctx.fail(preview.error);
        return ok({
          ...ctx,
          result: route === undefined ? preview.value : shownPreview(ctx.keptFields, type, route, preview.value),
        });
      };
    }),
    planImport: stepFactory((type: string) => {
      const paths = routedPaths(site, "site.planImport", type);
      const route = paths.route(type);
      return async (ctx: Context) => {
        const slug = route === undefined ? undefined : first(ctx.payload[route.slugField]);
        const locale = first(ctx.payload.locale);
        const parent: unknown = route?.parentField ? ctx.payload[route.parentField] : undefined;
        const check = ctx.importCheck ?? { status: "new" };
        const id = check.existingId ?? ctx.params.id;
        if (typeof slug !== "string" || slug === "")
          return ok({ ...ctx, importCheck: { ...check, path: { path: null, conflict: null } } });
        const preview = await paths.preview(type, {
          slug,
          ...(id ? { id } : {}),
          ...(typeof locale === "string" && locale !== "" ? { locale } : {}),
          ...(parent === null || (typeof parent === "string" && parent !== "") ? { parent } : {}),
        });
        if (isErr(preview)) return ctx.fail(preview.error);
        const namesParent =
          typeof parent === "string" && parent !== "" && !isKept(ctx.keptFields, route?.parentField ?? "");
        const path = {
          ...importPathOf(preview.value),
          ...(route !== undefined && hidesAddress(ctx.keptFields, route) ? { path: null } : {}),
          ...(namesParent ? { parent } : {}),
        };
        const blocked = path.conflict !== null && check.status !== "conflict";
        return ok({
          ...ctx,
          importCheck: { ...check, ...(blocked ? { status: "conflict", reason: "path" } : {}), path },
        });
      };
    }),
    omitHiddenBlocks: stepFactory((arg: string) => {
      const fields = hiddenBlockFields(site.model(), arg);
      return async (ctx: Context) => ok({ ...ctx, result: omitHiddenBlocksFromResult(ctx.result, fields) });
    }),
    attachPaths: stepFactory((arg: string) => {
      const { target: type, fixed } = parseStepArgument(arg);
      const paths = routedPaths(site, "site.attachPaths", type);
      const mode = fixed.reachable === true || fixed.reachable === "" ? "reachable" : "valid";
      const withPaths = (item: unknown): unknown =>
        isRecord(item) && typeof item.id === "string"
          ? {
              ...item,
              _paths: paths.pathsOf(type, item.id, mode),
              ...(mode === "valid" ? { _missingAbove: paths.missingAbove(type, item.id) } : {}),
            }
          : item;
      return async (ctx: Context) => {
        const result = ctx.result;
        if (isRecord(result) && Array.isArray(result.items))
          return ok({ ...ctx, result: { ...result, items: result.items.map(withPaths) } });
        return ok({ ...ctx, result: withPaths(result) });
      };
    }),
  }),

  describe: describeSite,
});
