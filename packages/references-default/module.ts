import { resolve } from "node:path";
import { z } from "zod";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { MEDIA_VIEW } from "@michaelthielemann/kestrel-contracts/media-view";
import { MIGRATIONS } from "@michaelthielemann/kestrel-contracts/migrations";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import "@michaelthielemann/kestrel-contracts/keptFields";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { customFailure, KestrelBootError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import {
  createReferencesDefault,
  INDEX_BUILDING,
  INDEX_TAKEN_OVER,
  MEDIA_TYPE_NOT_ACCEPTED,
  MEDIA_TYPE_NOT_ACCEPTED_STATUS,
  readSchemaFile,
  type IndexEntry,
  type References,
  type Referrer,
  type Refused,
  type Replaced,
  type SchemaSource,
} from "./impl.ts";
import {
  consentPerId,
  documentsIn,
  referencesConsent,
  refusedUse,
  usesFor,
  type HiddenTypes,
  type Uses,
} from "./deletes.ts";
import { REFERENCES_INSTANCE_STATE } from "./instanceState.ts";
import { INDEX_MIGRATION_PENDING, keepBuilt, pendingText, type Upkeep } from "./rebuild.ts";
import { progressText } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import {
  BREAK_REFERENCES,
  consentSchema,
  DELETE_REFUSAL_SCHEMA,
  deletePipelineSteps,
  REFERENCED,
  REFERENCES_CONSENT_PER_ID,
  type DeletePipelineRuns,
  type DeleteRefusal,
  type RefusalPipelines,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { isKept, refusedKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import {
  missingWriteCompanions,
  splitWriteCompanions,
} from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
export { REFERENCES_INSTANCE_STATE } from "./instanceState.ts";

export const configSchema = z
  .object({
    targets: z
      .record(
        z.string(),
        z.union([
          z.object({ content: z.string().min(1) }).strict(),
          z.object({ media: z.literal(true) }).strict(),
          z.object({ collection: z.string().min(1) }).strict(),
        ]),
      )
      .meta({ keys: "names" }),
    schemas: z
      .record(z.string(), z.union([z.string().min(1), z.record(z.string(), z.unknown())]))
      .meta({ keys: "names" })
      .optional(),
    watch: z.boolean().default(false),
    richtextLinks: z
      .boolean()
      .default(false)
      .describe(
        "Also index and rewrite kestrel:<type>:<id> links in richtext fields; the first boot after switching rebuilds the index",
      ),
    reportVerb: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional()
      .describe(
        "With it, references.report and the answers of the guards and referrer steps name only documents of collections the caller may <fromType>.<reportVerb> under the loaded authz module; what they leave out they count",
      ),
    accept: z
      .record(z.string(), z.array(z.string().min(1)).min(1))
      .optional()
      .describe(
        'Media type patterns ("video/*", "video/mp4") a ref field to a media target accepts, keyed "<type>.<field>"; references.check refuses a file of any other type',
      ),
  })
  .strict();

function refusalReason(refused: Refused): string {
  return `${refused.path.length === 0 ? "" : `${refused.path.join(".")} `}accepts only ${refused.accept.join(", ")}; the chosen file is ${refused.contentType}`;
}

type Instance = References & {
  upkeep: Upkeep;
  refTypes: readonly string[];
  reportAccess?: (identity: Identity, type: string) => Promise<Result<boolean, AuthzError>>;
  reportTypes?: () => string[];
  seesTrash: boolean;
  mediaTargets: readonly string[];
  contentTargets: ReadonlySet<string>;
  deletePipelineRuns?: DeletePipelineRuns;
};

const BUILDING = {
  503: `the reference index is being built after an update, a change of its configuration or a call of \`references.rebuild\` (\`details.reason\` \`${INDEX_BUILDING}\`, with \`done\` and \`total\`), another process on the same store has changed it (the same reason, with \`cause\`), or a migration is not applied (\`${INDEX_MIGRATION_PENDING}\`, with the ids in \`migrations\`)`,
};

const REFUSED_USE = `more documents refer to it than ${BREAK_REFERENCES} agrees to (\`details.reason\` \`${REFERENCED}\`, with \`total\`, \`hidden\` and the \`referrers\` the caller may read)`;

const guardSpec = (target: string): string => `references.guard:${target}`;

function guardRefusals(target: string, referrers: readonly Referrer[]): DeleteRefusal[] {
  const documents = new Map(referrers.map((r) => [`${r.type}\u0000${r.id}`, r]));
  return [...documents.values()].map((r) => ({
    reason: "reference",
    step: guardSpec(target),
    type: r.type,
    id: r.id,
    consent: BREAK_REFERENCES,
  }));
}

function refusalsFor(
  refs: Instance,
  deletedBy: string | undefined,
  target: string,
): ((referrers: readonly Referrer[]) => DeleteRefusal[]) | undefined {
  if (deletedBy === undefined) return undefined;
  const runs = refs.deletePipelineRuns;
  if (runs === undefined) throw new Error("references/default: deletedBy is read in attach, which has not run");
  return runs(deletedBy, guardSpec(target)) ? (referrers) => guardRefusals(target, referrers) : () => [];
}

const REFERRER_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string" },
    fields: { type: "array", items: { type: "string" } },
    id: { type: "string" },
    via: { type: "string", enum: ["field", "body"] },
    locales: {
      type: "array",
      items: { type: "string" },
      description:
        "The locales under which the document references the target; empty when a reference sits in a field that is not localized, so the use holds in every language",
    },
  },
  required: ["type", "fields", "id", "via", "locales"],
};
const REFERRERS_SCHEMA = { type: "array", items: REFERRER_SCHEMA };
const REFUSALS_SCHEMA = { type: "array", items: DELETE_REFUSAL_SCHEMA };

const COUNT_SCHEMA = { type: "integer", minimum: 0 };
const TOTAL = {
  ...COUNT_SCHEMA,
  description: "how many documents refer to it, those the caller may not read included",
};
const HIDDEN = { ...COUNT_SCHEMA, description: "how many of them the caller may not read; referrers leaves them out" };
/** The member of an answer that names what a restored document refers to although it is not there. */
export const MISSING_ANSWER = "_missingReferences";
const MISSING_LIMIT = 50;
const MISSING_SCHEMA = {
  type: "object",
  properties: {
    references: {
      type: "array",
      items: {
        type: "object",
        properties: {
          field: { type: "string" },
          to: { type: "string", description: "the target, such as media" },
          id: { type: "string" },
          inTrash: { type: "boolean", description: "whether it is a file that can be restored from the trash" },
        },
        required: ["field", "to", "id", "inTrash"],
      },
    },
    total: { type: "integer" },
  },
  required: ["references", "total"],
};
const CONSENT_SCHEMA = consentSchema("may be left with a broken reference");
const SKIPPED_ITEM = {
  type: "object",
  properties: { id: { type: "string" }, reason: { type: "string" }, total: TOTAL },
  required: ["id", "reason"],
};

const perId = (schema: Record<string, unknown>) => ({ type: "object", additionalProperties: schema });

function answerSchema(many: boolean, asksRefusals: boolean) {
  const of = many ? perId : (schema: Record<string, unknown>) => schema;
  return {
    type: "object",
    properties: {
      referrers: of(REFERRERS_SCHEMA),
      total: of(TOTAL),
      hidden: of(HIDDEN),
      ...(asksRefusals ? { refusals: of(REFUSALS_SCHEMA) } : {}),
    },
    required: ["referrers", "total", "hidden", ...(asksRefusals ? ["refusals"] : [])],
  };
}

type CheckArgument = { type: string; origin?: "trash" | "revision" | "import" };

function checkArgument(arg: string): CheckArgument {
  const { target: type, raw } = parseStepArgument(arg);
  const { origin, ...others } = raw;
  if (
    Object.keys(others).length > 0 ||
    (origin !== undefined && origin !== "trash" && origin !== "revision" && origin !== "import")
  )
    throw new KestrelBootError(
      "references/default",
      `references.check:${arg}: the argument after the type is origin=trash, origin=revision or origin=import`,
      "step-argument",
    );
  return origin === undefined ? { type } : { type, origin };
}

function checkSummary({ type, origin }: CheckArgument): string {
  if (origin === undefined)
    return `Referenced ids of ${type} must exist, except one the stored document holds in the same field and language`;
  if (origin === "import")
    return `Referenced ids of ${type} from a transfer file must exist, unless the user of the job accepted references to nothing`;
  return `Referenced ids of ${type} from ${origin === "trash" ? "the trash" : "an older version"} may name what is missing`;
}

function replacedBy(ctx: Context): Replaced {
  const locale = ctx.params.locale ?? first(ctx.payload.locale);
  return {
    ...(ctx.params.id === undefined ? {} : { id: ctx.params.id }),
    ...(locale === undefined || locale === "" ? {} : { locale }),
  };
}

function recheckedIds(ctx: Context): string[] | undefined {
  const result = isRecord(ctx.result) ? ctx.result : {};
  const ids = Array.isArray(result.ids) ? result.ids : [result.id ?? ctx.params.id];
  const named = ids.filter((id): id is string => typeof id === "string" && id !== "");
  return Array.isArray(result.ids) || named.length > 0 ? named : undefined;
}

async function hiddenTypes(
  refs: Instance,
  identity: Identity | undefined,
  types: Iterable<string>,
): Promise<Result<Set<string>, AuthzError>> {
  const hidden = new Set<string>();
  const access = refs.reportAccess;
  if (access === undefined) return ok(hidden);
  for (const type of new Set(types)) {
    const decision = identity === undefined ? ok(false) : await access(identity, type);
    if (isErr(decision)) return decision;
    if (!decision.value) hidden.add(type);
  }
  return ok(hidden);
}

async function visibleRows(
  refs: Instance,
  identity: Identity | undefined,
  rows: IndexEntry[],
): Promise<Result<IndexEntry[], AuthzError>> {
  const hidden = await hiddenTypes(
    refs,
    identity,
    rows.map((row) => row.fromType),
  );
  if (isErr(hidden)) return hidden;
  return ok(rows.filter((row) => !hidden.value.has(row.fromType)));
}

const hiddenIn =
  (refs: Instance): HiddenTypes =>
  (identity, types) =>
    hiddenTypes(refs, identity, types);

async function usesOf(
  refs: Instance,
  identity: Identity | undefined,
  target: string,
  id: string,
): Promise<Result<Uses, KestrelError>> {
  const referrers = await refs.referrers(target, id);
  return isErr(referrers) ? referrers : usesFor(hiddenIn(refs), identity, referrers.value);
}

interface Selected {
  id: string;
  targetId: string;
  item: unknown;
  partOf?: string;
}

const selectionKey = (refs: Pick<Instance, "contentTargets">, target: string): "entries" | "ids" =>
  refs.contentTargets.has(target) ? "entries" : "ids";

function selectedIn(selection: readonly unknown[]): Selected[] {
  return selection.flatMap((item): Selected[] => {
    if (typeof item === "string") return [{ id: item, targetId: item, item }];
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.documentId !== "string") return [];
    return [
      {
        id: item.id,
        targetId: item.documentId,
        item,
        ...(typeof item.parentEntry === "string" ? { partOf: item.parentEntry } : {}),
      },
    ];
  });
}

const MEDIA_CHANGES = new Set([
  "media.trash",
  "media.trashFolder",
  "media.restore",
  "media.remove",
  "media.removeTrashed",
  "media.removeFolder",
  "media.purge",
]);

function unrecheckedMedia(manifest: RefusalPipelines, targets: readonly string[]) {
  return manifest.pipelines.flatMap((pipeline) => {
    const change = pipeline.steps.filter((step) => MEDIA_CHANGES.has(step.name)).at(-1);
    if (change === undefined) return [];
    const after = new Set(pipeline.steps.slice(pipeline.steps.indexOf(change) + 1).map((step) => step.spec));
    return targets
      .filter((target) => !after.has(`references.recheck:${target}`))
      .map((target) => ({
        check: "media-change-without-reference-recheck",
        pipeline: pipeline.name,
        message: `pipeline "${pipeline.name}" runs ${change.name} without references.recheck:${target} after it; references to the files keep their old state in the report of missing targets until references.scan runs`,
        hint: `add references.recheck:${target} after ${change.name}`,
      }));
  });
}

export default defineModule({
  name: "references/default",
  provides: [],
  requires: [CONTENT, PERSISTENCE],
  optional: [MEDIA, MEDIA_VIEW, AUTHZ, MIGRATIONS],
  instanceState: REFERENCES_INSTANCE_STATE,
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const authz = deps.find(AUTHZ);
    const verb = config.reportVerb;
    if (verb !== undefined && authz === undefined)
      throw new Error("references/default: reportVerb needs a module that provides authz@1");
    const schemas: Record<string, SchemaSource> = {};
    for (const [key, source] of Object.entries(config.schemas ?? {})) {
      schemas[key] =
        typeof source === "string" ? await readSchemaFile(key, resolve(deps.root, source)) : { schema: source };
    }
    const content = deps.get(CONTENT);
    const refs = createReferencesDefault(
      {
        targets: config.targets,
        schemas,
        watch: config.watch,
        richtextLinks: config.richtextLinks,
        ...(config.accept === undefined ? {} : { accept: config.accept }),
      },
      content,
      maskedPersistence(deps.get(PERSISTENCE)),
      Date.now,
      deps.find(MEDIA),
      (message, data) => logWarn(deps.logger, message, data),
      deps.find(MIGRATIONS),
      deps.find(MEDIA_VIEW),
    );
    const types = Object.entries(content.model().types);
    const refTypes = types
      .filter(([, type]) =>
        Object.values(type.fields).some((field) => (typeof field === "string" ? field : field.type) === "ref"),
      )
      .map(([name]) => name);
    const mediaTargets = Object.entries(config.targets).flatMap(([name, target]) => ("media" in target ? [name] : []));
    const contentTargets = new Set(
      Object.entries(config.targets).flatMap(([name, target]) => ("content" in target ? [name] : [])),
    );
    const instance = Object.assign(refs, {
      contentTargets,
      upkeep: await keepBuilt(refs, deps.logger),
      refTypes,
      mediaTargets,
      seesTrash: deps.find(MEDIA_VIEW) !== undefined,
    });
    if (verb === undefined || authz === undefined) return instance;
    return Object.assign(instance, {
      reportAccess: (identity: Identity, type: string) => authz.can(identity, `${type}.${verb}`),
      reportTypes: () => Object.keys(content.model().types),
    });
  },

  attach(refs, kestrel) {
    const manifest = kestrel.describe();
    refs.deletePipelineRuns = deletePipelineSteps(manifest, "references/default", [
      "references.referrers",
      "references.referrersMany",
    ]);
    const missing = missingWriteCompanions(manifest, "write-without-reference-index", {
      write: {
        step: "references.index",
        after: true,
        consequence: "the reference index keeps the references from before the save until it is rebuilt",
      },
      remove: {
        step: "references.unindex",
        after: false,
        consequence: "the reference index keeps the references of a deleted document until it is rebuilt",
      },
      removeTranslation: {
        step: "references.index",
        after: true,
        consequence: "the reference index keeps the references of the removed translation until it is rebuilt",
      },
    });
    const unchecked = missingWriteCompanions(manifest, "write-without-reference-check", {
      write: {
        step: "references.check",
        after: false,
        before: true,
        consequence: "a ref field stores any text, also one that is the id of no document",
        types: refs.refTypes,
      },
    });
    const lost =
      "when the process ends between the two, the reference index lacks the references of the entry until it is rebuilt, and what only they use can be deleted as not used";
    const apart = splitWriteCompanions(manifest, "reference-index-outside-atomic-group", {
      write: { step: "references.index", after: true, consequence: lost },
      remove: {
        step: "references.unindex",
        after: false,
        consequence:
          "when the process ends between the two, the reference index keeps the references of a deleted document, or lacks those of one that is still there, until it is rebuilt",
      },
      removeTranslation: {
        step: "references.index",
        after: true,
        consequence:
          "when the process ends between the two, the reference index keeps the references of the removed translation until it is rebuilt",
      },
    });
    const blind =
      refs.mediaTargets.length === 0 || refs.seesTrash
        ? []
        : [
            {
              check: "references-without-media-view",
              message: `no module provides media-view@1, so references to a file in the trash count as intact until the file is deleted for good`,
              hint: "load a media module that provides media-view@1",
            },
          ];
    for (const warning of [
      ...missing,
      ...unchecked,
      ...apart,
      ...blind,
      ...unrecheckedMedia(manifest, refs.mediaTargets),
    ])
      kestrel.warn?.(warning);
  },

  health(refs) {
    const building = refs.building();
    const pending = refs.pending();
    if (building === null)
      return pending.length === 0
        ? { ok: true }
        : { ok: true, note: `the reference index cannot be read: ${pendingText(pending)}` };
    const { failed, ...progress } = building;
    return {
      ok: true,
      note: progressText("the reference index", building),
      progress: { what: "reference index", ...progress, ...(failed ? { failed } : {}) },
    };
  },

  teardown: (refs) => refs.upkeep.end(),

  steps: (refs) => ({
    check: stepFactory((arg: string) => {
      const { type, origin } = checkArgument(arg);
      return async (ctx: Context) => {
        const missing =
          origin === undefined || (origin === "import" && ctx.acceptsBroken !== true)
            ? await refs.missing(type, ctx.payload, replacedBy(ctx))
            : ok([]);
        if (isErr(missing)) return ctx.fail(missing.error);
        if (missing.value.length > 0) {
          const message = missing.value
            .map((m) => `${m.field} references ${m.to}/${m.id} which does not exist`)
            .join("; ");
          const kept = refusedKept(
            ctx,
            type,
            missing.value.map(({ field }) => field),
            message,
          );
          if (kept !== undefined) return ctx.fail(kept);
          return ctx.fail("DANGLING_REF", `${type}: ${message}`, {
            fields: missing.value.map((m) => ({
              field: m.field,
              message: `references ${m.to}/${m.id} which does not exist`,
            })),
            refs: missing.value.map((m) => ({ field: m.field, to: m.to, id: m.id })),
          });
        }
        const refused = await refs.refused(type, ctx.payload);
        if (isErr(refused)) return ctx.fail(refused.error);
        if (refused.value.length > 0) {
          const message = refused.value.map((r) => `${r.field} ${refusalReason(r)}`).join("; ");
          const kept = refusedKept(
            ctx,
            type,
            refused.value.map(({ field }) => field),
            message,
          );
          if (kept !== undefined) return ctx.fail(kept);
          return ctx.fail(
            customFailure(MEDIA_TYPE_NOT_ACCEPTED, MEDIA_TYPE_NOT_ACCEPTED_STATUS, `${type}: ${message}`, {
              details: {
                fields: refused.value.map((r) => ({ field: r.field, message: refusalReason(r) })),
                refs: refused.value.map((r) => ({
                  field: r.field,
                  path: r.path,
                  to: r.to,
                  id: r.id,
                  contentType: r.contentType,
                  accept: r.accept,
                })),
              },
            }),
          );
        }
        return ok(ctx);
      };
    }),
    remap: stepFactory((type: string) => async (ctx: Context) => {
      const ids = ctx.remap?.ids ?? {};
      const defer = ctx.remap?.defer ?? [];
      const payload = await refs.remap(type, ctx.payload, ids, defer);
      if (isErr(payload)) return ctx.fail(payload.error);
      const same = new Set(Object.keys(ctx.body).filter((field) => ctx.body[field] === ctx.payload[field]));
      const body = await refs.remap(
        type,
        Object.fromEntries(Object.entries(ctx.body).filter(([field]) => !same.has(field))),
        ids,
        defer,
      );
      if (isErr(body)) return ctx.fail(body.error);
      const remapped = Object.fromEntries(
        Object.keys(ctx.body).map((field) => [
          field,
          same.has(field) ? payload.value.data[field] : body.value.data[field],
        ]),
      );
      return ok({ ...ctx, payload: payload.value.data, body: remapped, foundRefs: payload.value.found });
    }),
    index: stepFactory((type: string) => async (ctx: Context) => {
      const result = boundaryCast<{ id?: unknown } | undefined>(ctx.result, "json");
      const id = result?.id;
      if (typeof id !== "string") throw new Error(`references.index:${type}: no document id in result`);
      const indexed = await refs.index(type, id);
      if (isErr(indexed)) return ctx.fail(indexed.error);
      return ok(ctx);
    }),
    unindex: stepFactory((type: string) => async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const removed = await refs.unindex(type, ctx.params.id);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok(ctx);
    }),
    recheck: stepFactory((target: string) => async (ctx: Context) => {
      const ids = recheckedIds(ctx);
      if (ids === undefined)
        throw new Error(`references.recheck:${target}: no id in result.ids, result.id or params.id`);
      const rechecked = await refs.recheck(target, ids);
      if (isErr(rechecked)) return ctx.fail(rechecked.error);
      return ok(ctx);
    }),
    nameMissing: stepFactory((type: string) => async (ctx: Context) => {
      const result = isRecord(ctx.result) ? ctx.result : {};
      if (typeof result.id !== "string") throw new Error(`references.nameMissing:${type}: no document id in result`);
      const broken = await refs.brokenIn(type, result.id);
      if (isErr(broken)) return ctx.fail(broken.error);
      const shown = broken.value.filter(({ field }) => !isKept(ctx.keptFields, field));
      return ok(
        shown.length === 0
          ? ctx
          : {
              ...ctx,
              result: {
                ...result,
                [MISSING_ANSWER]: { references: shown.slice(0, MISSING_LIMIT), total: shown.length },
              },
            },
      );
    }),
    guard: stepFactory((target: string) => async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const agreed = referencesConsent(ctx);
      if (isErr(agreed)) return agreed;
      const uses = await usesOf(refs, ctx.identity, target, ctx.params.id);
      if (isErr(uses)) return ctx.fail(uses.error);
      const refusal = refusedUse(
        { kept: `${target}/${ctx.params.id} was not deleted`, it: "it" },
        uses.value,
        agreed.value,
      );
      return refusal === undefined ? ok(ctx) : ctx.fail(refusal);
    }),
    referrers: stepFactory((arg: string) => {
      const {
        target,
        raw: { deletedBy },
      } = parseStepArgument(arg);
      return async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const uses = await usesOf(refs, ctx.identity, target, ctx.params.id);
        if (isErr(uses)) return ctx.fail(uses.error);
        const refusals = refusalsFor(refs, deletedBy, target);
        return ok({
          ...ctx,
          result: { ...uses.value, ...(refusals === undefined ? {} : { refusals: refusals(uses.value.referrers) }) },
        });
      };
    }),
    referrersMany: stepFactory((arg: string) => {
      const {
        target,
        raw: { deletedBy },
      } = parseStepArgument(arg);
      return async (ctx: Context) => {
        const rawIds: unknown = ctx.payload.ids;
        const raw: string[] = Array.isArray(rawIds)
          ? rawIds.filter((id): id is string => typeof id === "string")
          : typeof rawIds === "string"
            ? [rawIds]
            : [];
        const ids = [
          ...new Set(
            raw
              .flatMap((id) => id.split(","))
              .map((id) => id.trim())
              .filter((id) => id !== ""),
          ),
        ];
        if (ids.length === 0) return ctx.fail("VALIDATION", "references: missing ids");
        if (ids.length > 200) return ctx.fail("VALIDATION", "references: at most 200 ids");
        const found = await refs.referrersMany(target, ids);
        if (isErr(found)) return ctx.fail(found.error);
        const uses = new Map<string, Uses>();
        for (const [id, referrers] of found.value) {
          const seen = await usesFor(hiddenIn(refs), ctx.identity, referrers);
          if (isErr(seen)) return ctx.fail(seen.error);
          uses.set(id, seen.value);
        }
        const each = <T>(of: (uses: Uses) => T): Record<string, T> =>
          Object.fromEntries([...uses].map(([id, use]) => [id, of(use)]));
        const refusals = refusalsFor(refs, deletedBy, target);
        return ok({
          ...ctx,
          result: {
            referrers: each((use) => use.referrers),
            total: each((use) => use.total),
            hidden: each((use) => use.hidden),
            ...(refusals === undefined ? {} : { refusals: each((use) => refusals(use.referrers)) }),
          },
        });
      };
    }),
    guardAll: stepFactory((target: string) => async (ctx: Context) => {
      const result = boundaryCast<{ ids?: unknown } | undefined>(ctx.result, "json");
      const ids = result?.ids;
      if (!Array.isArray(ids)) throw new Error(`references.guardAll:${target}: no ids in result`);
      const agreed = referencesConsent(ctx);
      if (isErr(agreed)) return agreed;
      const wanted = boundaryCast<string[]>(ids, "json");
      const found = await refs.referrersMany(target, wanted);
      if (isErr(found)) return ctx.fail(found.error);
      const referenced = wanted.filter((id) => (found.value.get(id) ?? []).length > 0);
      const uses = await usesFor(hiddenIn(refs), ctx.identity, [...found.value.values()].flat());
      if (isErr(uses)) return ctx.fail(uses.error);
      const refusal = refusedUse(
        { kept: `none of ${wanted.length} ${target} item(s) was deleted`, it: "them" },
        uses.value,
        agreed.value,
        { referenced },
      );
      return refusal === undefined ? ok(ctx) : ctx.fail(refusal);
    }),
    dropReferenced: stepFactory((target: string) => async (ctx: Context) => {
      const key = selectionKey(refs, target);
      const result = isRecord(ctx.result) ? ctx.result : {};
      const selection = result[key];
      if (!Array.isArray(selection)) throw new Error(`references.dropReferenced:${target}: no ${key} in result`);
      const selected = selectedIn(selection);
      const agreed = consentPerId(ctx);
      if (isErr(agreed)) return agreed;
      const skipped: unknown[] = Array.isArray(result.skipped) ? result.skipped.map((entry: unknown) => entry) : [];
      const targets = [...new Set(selected.map(({ targetId }) => targetId))];
      const found = await refs.referrersMany(target, targets);
      if (isErr(found)) return ctx.fail(found.error);
      const present = key === "ids" ? ok(new Set<string>()) : await refs.existing(target, targets);
      if (isErr(present)) return ctx.fail(present.error);
      const kept: unknown[] = [];
      const agreedFor = new Map<string, number>();
      for (const { id, targetId } of selected)
        agreedFor.set(targetId, Math.max(agreedFor.get(targetId) ?? 0, agreed.value.get(id) ?? 0));
      const chosen = new Set(selected.map(({ id }) => id));
      for (const { id, targetId, item, partOf } of selected) {
        const total = present.value.has(targetId) ? 0 : documentsIn(found.value.get(targetId) ?? []);
        if (total <= (agreedFor.get(targetId) ?? 0)) kept.push(item);
        else if (partOf === undefined || !chosen.has(partOf)) skipped.push({ id, reason: REFERENCED, total });
      }
      return ok({ ...ctx, result: { ...result, [key]: kept, skipped } });
    }),
    scan: async (ctx: Context) => {
      const result = await refs.scan();
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },
    report: async (ctx: Context) => {
      const result = await refs.report(first(ctx.payload.target));
      if (isErr(result)) return ctx.fail(result.error);
      const visible = await visibleRows(refs, ctx.identity, result.value);
      if (isErr(visible)) return ctx.fail(visible.error);
      return ok({ ...ctx, result: visible.value });
    },
    reportScope: async (ctx: Context) => {
      const hidden = await hiddenTypes(refs, ctx.identity, refs.reportTypes?.() ?? []);
      if (isErr(hidden)) return ctx.fail(hidden.error);
      const filtered = refs.reportAccess !== undefined && (ctx.identity === undefined || hidden.value.size > 0);
      return ok({ ...ctx, result: { filtered } });
    },
    rebuild: async (ctx: Context) => {
      const result = await refs.rebuild().catch((thrown: unknown) => {
        refs.upkeep.retry(thrown);
        throw thrown;
      });
      if (isErr(result)) {
        refs.upkeep.retry(result.error);
        return ctx.fail(result.error);
      }
      return ok({ ...ctx, result: result.value });
    },
  }),

  describe: (refs) => ({
    check: (arg: string) => ({
      effect: "read" as const,
      summary: `${checkSummary(checkArgument(arg))}, and a referenced media file must have a type its field accepts`,
      reads: checkArgument(arg).origin === "import" ? ["acceptsBroken?"] : [],
      writes: [],
      input: { type: "object", additionalProperties: true },
      errors: {
        400: `a referenced document does not exist (DANGLING_REF), or a referenced media file has a type its field does not accept (${MEDIA_TYPE_NOT_ACCEPTED})`,
      },
      atomicSafe: true,
    }),
    remap: (type: string) => ({
      effect: "read" as const,
      summary: `Rewrite every reference of a ${type} entry in body and payload to the id remap.ids gives for <target>:<old id>, at the positions references.index indexes; write every reference found before the rewrite to foundRefs, and each field remap.defer names that the entry holds as null`,
      reads: ["remap?", "body", "payload"],
      writes: ["body", "payload", "foundRefs"],
      input: { type: "object", additionalProperties: true },
      errors: {
        400: "remap.defer names a field that is not an optional ref field, or a new id in remap.ids is not a lower-case UUID",
      },
      atomicSafe: true,
    }),
    index: (type: string) => ({
      effect: "write" as const,
      summary: `Index the references of a ${type} document and take the broken mark off those to it`,
      reads: ["result.id"],
      writes: [],
      atomicSafe: true,
    }),
    unindex: (type: string) => ({
      effect: "write" as const,
      summary: `Drop indexed references of a ${type} document and mark those to it as broken`,
      reads: ["params.id"],
      writes: [],
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    recheck: (target: string) => ({
      effect: "write" as const,
      summary: `Mark the references to the ${target} of result.ids, else of result.id or params.id, as broken or intact, by whether it exists; a file in the trash does not`,
      reads: ["result.ids?", "result.id?", "params.id?"],
      writes: [],
      errors: { 503: "the store is unavailable" },
      atomicSafe: true,
    }),
    nameMissing: (type: string) => ({
      effect: "read" as const,
      summary: `Name what the ${type} document of result.id refers to although it is not there, up to ${MISSING_LIMIT} references, as result.${MISSING_ANSWER}; for a file it says whether it lies in the trash; nothing when all is there`,
      reads: ["result.id", "keptFields?"],
      writes: [`result.${MISSING_ANSWER}?`],
      extendsOutput: { type: "object", properties: { [MISSING_ANSWER]: MISSING_SCHEMA }, required: [] },
      errors: { 503: "the store is unavailable" },
      atomicSafe: true,
    }),
    guard: (target: string) => ({
      effect: "read" as const,
      summary: `Refuse deletion while ${target} is referenced by more documents than ${BREAK_REFERENCES} agrees to`,
      reads: ["params.id", ...(refs.reportAccess === undefined ? [] : ["identity?"])],
      writes: [],
      query: { [BREAK_REFERENCES]: CONSENT_SCHEMA },
      errors: { 400: `missing id, or ${BREAK_REFERENCES} is not a whole number`, 409: REFUSED_USE, ...BUILDING },
      atomicSafe: true,
    }),
    referrers: (arg: string) => {
      const { target, raw } = parseStepArgument(arg);
      return {
        effect: "read" as const,
        summary: `Documents referencing a ${target}${raw.deletedBy === undefined ? "" : ` and what the guard of ${raw.deletedBy} refuses over`}`,
        reads: ["params.id", ...(refs.reportAccess === undefined ? [] : ["identity?"])],
        writes: ["result"],
        errors: { 400: "missing id", ...BUILDING },
        output: answerSchema(false, raw.deletedBy !== undefined),
        atomicSafe: true,
      };
    },
    referrersMany: (arg: string) => {
      const { target, raw } = parseStepArgument(arg);
      return {
        effect: "read" as const,
        summary: `Documents referencing each of up to 200 ${target} ids${raw.deletedBy === undefined ? "" : ` and what the guard of ${raw.deletedBy} refuses over`}`,
        reads: refs.reportAccess === undefined ? [] : ["identity?"],
        writes: ["result"],
        query: { ids: { type: "string" } },
        output: answerSchema(true, raw.deletedBy !== undefined),
        errors: { 400: "missing ids or more than 200 ids", ...BUILDING },
        atomicSafe: true,
      };
    },
    guardAll: (target: string) => ({
      effect: "read" as const,
      summary: `Refuse while more documents than ${BREAK_REFERENCES} agrees to refer to the ${target} ids in result.ids`,
      reads: ["result.ids", ...(refs.reportAccess === undefined ? [] : ["identity?"])],
      writes: [],
      query: { [BREAK_REFERENCES]: CONSENT_SCHEMA },
      errors: { 400: `${BREAK_REFERENCES} is not a whole number`, 409: REFUSED_USE, ...BUILDING },
    }),
    dropReferenced: (target: string) => {
      const key = selectionKey(refs, target);
      return {
        effect: "read" as const,
        summary: `Keep only the ${target} in ${key === "entries" ? "result.entries, by documentId," : "result.ids"} that no more documents refer to than body.${BREAK_REFERENCES} names for its id${key === "entries" ? " or for another entry of its document" : ""}, none without it, and add each other one to result.skipped as { id, reason: "${REFERENCED}", total }, so a following delete leaves it alone${key === "entries" ? ", an entry that goes with another one by that one; an entry whose document is stored passes" : ""}`,
        reads: [`result.${key}`, "result.skipped?"],
        writes: [`result.${key}`, "result.skipped"],
        input: {
          type: "object",
          properties: { [BREAK_REFERENCES]: REFERENCES_CONSENT_PER_ID },
          additionalProperties: true,
        },
        extendsOutput: {
          type: "object",
          properties: {
            ...(key === "ids" ? { ids: { type: "array", items: { type: "string" } } } : {}),
            skipped: { type: "array", items: SKIPPED_ITEM },
          },
          required: [...(key === "ids" ? ["ids"] : []), "skipped"],
        },
        errors: { 400: `body.${BREAK_REFERENCES} does not name a whole number for each id`, ...BUILDING },
      };
    },
    scan: {
      effect: "write",
      summary: "Re-check every reference",
      reads: [],
      writes: ["result"],
      errors: BUILDING,
      output: {
        type: "object",
        properties: { checked: { type: "number" }, broken: { type: "number" } },
        required: ["checked", "broken"],
      },
    },
    report: {
      effect: "read",
      summary: "Broken references; with reportVerb only those of collections the caller may <fromType>.<reportVerb>",
      reads: refs.reportAccess === undefined ? [] : ["identity?"],
      writes: ["result"],
      query: { target: { type: "string" } },
      errors: { 400: "unknown target", ...BUILDING },
      output: {
        type: "array",
        items: {
          type: "object",
          properties: {
            fromType: { type: "string" },
            fromId: { type: "string" },
            field: { type: "string" },
            locale: { type: "string" },
            toTarget: { type: "string" },
            toId: { type: "string" },
            via: { type: "string", enum: ["field", "body"] },
            broken: { type: "boolean" },
            checkedAt: { type: ["number", "null"] },
          },
          required: ["fromType", "fromId", "field", "locale", "toTarget", "toId", "via", "broken", "checkedAt"],
        },
      },
      atomicSafe: true,
    },
    reportScope: {
      effect: "read",
      summary: "Whether references.report leaves rows out for the caller, as result.filtered",
      reads: refs.reportAccess === undefined ? [] : ["identity?"],
      writes: ["result"],
      output: { type: "object", properties: { filtered: { type: "boolean" } }, required: ["filtered"] },
      atomicSafe: true,
    },
    rebuild: {
      effect: "write",
      summary: "Rebuild the reference index",
      reads: [],
      writes: ["result"],
      errors: {
        503: `another process has taken the index over meanwhile (\`details.reason\` \`${INDEX_TAKEN_OVER}\`)`,
      },
      output: {
        type: "object",
        properties: { documents: { type: "number" }, entries: { type: "number" } },
        required: ["documents", "entries"],
      },
    },
  }),
});
