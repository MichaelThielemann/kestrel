import { z } from "zod";
import "@michaelthielemann/kestrel-contracts/authn";
import { CONTENT, type Content, type ContentError } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import "@michaelthielemann/kestrel-contracts/verifiedUser";
import {
  REVISIONS,
  type NewRevision,
  type RestoreReport,
  type RevisionAuthor,
  type RevisionSummary,
} from "@michaelthielemann/kestrel-contracts/revisions";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import {
  createRevisionsDefault,
  documentOf,
  restoreReportOf,
  snapshotFields,
  statusOf,
  withoutDropped,
  withoutSize,
  type RevisionsConfig,
  type RevisionsDefault,
} from "./impl.ts";
import {
  correctedOutput,
  NOTES_CORRECTIONS,
  unmergedCorrections,
  withCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctSentTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import {
  UNDECLARED_ANSWER,
  UNDECLARED_RESTORED,
  undeclaredRestored,
} from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { LENGTH_LIMITS } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import {
  ABSORB_QUERY,
  APPLIED,
  COPY_SCHEMA,
  EXPECTED_QUERY,
  FLAGGED,
  KEEP_QUERY,
  MARK,
  PAGE,
  READ_COPY,
  READ_QUERY,
  SAVE_QUERY,
  applyCopyStep,
  dropCopyStep,
  keepLiveStep,
  listCopiesStep,
  markCopiesStep,
  readCopyStep,
  reportCopyStep,
  saveCopyStep,
} from "./copies.steps.ts";
import { workingCopyProblems } from "./copies.attach.ts";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import {
  isKept,
  withheldNotice,
  WITHHELD_NOTICE,
  withoutKept,
} from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import {
  conditionsOfManifest,
  emptyTextConditions,
  type ConditionFields,
} from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import { keptEmptyTexts } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import {
  missingWriteCompanions,
  type MissingWriteCompanion,
  type WritePipelines,
} from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
export { REVISIONS_REASONS, type RevisionsReason } from "./reasons.ts";

/** The locale recorded when the consumer's content model declares no locales at all. */
export const NO_LOCALE = "*";

export const configSchema = z
  .object({
    keep: z.number().int().positive().default(50),
    maxSnapshotBytes: z.number().int().positive().default(1048576),
    pruneOnWrite: z.boolean().default(true),
    statusField: z.string().min(1).default("status"),
    liveStatuses: z.array(z.string().min(1)).default(["published"]),
    maxLimit: z.number().int().positive().default(100),
    workingCopies: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "The collections whose live locales keep edits in a working copy until a person with the right applies it; empty leaves the feature off, and the table is then not created",
      ),
  })
  .strict();

export type Instance = RevisionsDefault & {
  config: RevisionsConfig;
  defaultLocale: string;
  content?: Content;
  logger: Logger;
  conditions: { found: ConditionFields };
};

const AUTHOR_SCHEMA: JsonSchema = {
  type: "object",
  properties: { id: { type: ["string", "null"] }, name: { type: ["string", "null"] } },
  required: ["id", "name"],
};
const SUMMARY_PROPERTIES: Record<string, JsonSchema> = {
  id: { type: "string" },
  collection: { type: "string" },
  documentId: { type: "string" },
  locale: { type: "string" },
  parentId: { type: ["string", "null"] },
  createdAt: { type: "number" },
  author: AUTHOR_SCHEMA,
  kind: { type: "string", enum: ["save", "restore"] },
  label: { type: ["string", "null"] },
  status: { type: ["string", "null"] },
  live: { type: "boolean" },
  bytes: {
    type: "number",
    description:
      "Missing where the caller may not see every field, since the size of the whole tells what the others hold",
  },
  skipped: { type: "boolean" },
};
const SUMMARY_REQUIRED = Object.keys(SUMMARY_PROPERTIES).filter((name) => name !== "bytes");
const SUMMARY_SCHEMA: JsonSchema = { type: "object", properties: SUMMARY_PROPERTIES, required: SUMMARY_REQUIRED };
const KEEPS_FIELDS = {
  code: "kept-fields",
  message: "A restore leaves the fields this account may not see as they are.",
};

const RESTORE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    revisionId: { type: "string" },
    dropped: { type: "array", items: { type: "string" } },
    missing: { type: "array", items: { type: "string" } },
    notice: {
      type: "object",
      description:
        "Fields the restore left as they are because the account may not change them, for whoever that holds, whether or not the version differs in them",
      properties: { code: { type: "string", enum: [KEEPS_FIELDS.code] }, message: { type: "string" } },
      required: ["code", "message"],
    },
  },
  required: ["revisionId", "dropped", "missing"],
};
const REVISION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    ...SUMMARY_PROPERTIES,
    snapshot: { type: ["object", "null"] },
    restore: RESTORE_SCHEMA,
    notice: WITHHELD_NOTICE,
  },
  required: [...SUMMARY_REQUIRED, "snapshot"],
};
const PAGE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    items: { type: "array", items: SUMMARY_SCHEMA },
    total: { type: "number" },
    head: { type: ["string", "null"] },
    notice: WITHHELD_NOTICE,
  },
  required: ["items", "total", "head"],
};
const REPORT_SCHEMA: JsonSchema = {
  type: "object",
  properties: { inspected: { type: "number" }, removed: { type: "number" } },
  required: ["inspected", "removed"],
};
const LABEL_SCHEMA: JsonSchema = {
  type: "object",
  properties: { label: { type: ["string", "null"], maxLength: LENGTH_LIMITS.versionName } },
  required: ["label"],
  additionalProperties: false,
};
const LOCALE_QUERY: Record<string, JsonSchema> = { locale: { type: "string" } };
const TARGET_SCHEMA: JsonSchema = {
  type: ["object", "null"],
  properties: { id: { type: "string" }, name: { type: "string" } },
  required: ["id", "name"],
};
const REASSIGN_SCHEMA: JsonSchema = {
  type: "object",
  properties: { from: { type: "string" }, to: TARGET_SCHEMA, revisions: { type: "number" } },
  required: ["from", "to", "revisions"],
};

function localeOf(ctx: Context, fallback: string): string {
  return ctx.params.locale ?? first(ctx.payload.locale) ?? fallback;
}

function authorOf(ctx: Context, anonymous: string | null = null): RevisionAuthor {
  if (!ctx.identity) return { id: null, name: anonymous };
  const username = ctx.identity.claims.username;
  const name = ctx.identity.claims.name;
  return {
    id: ctx.identity.id,
    name: typeof username === "string" ? username : typeof name === "string" ? name : null,
  };
}

function countOf(ctx: Context, key: string): number | undefined {
  const raw = ctx.payload[key];
  const value = typeof raw === "number" ? raw : Number(first(raw) ?? Number.NaN);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function labelOf(ctx: Context): string | null {
  const raw = ctx.payload.label;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

function formerAuthorOf(ctx: Context): string | null {
  if (ctx.params.id !== undefined) return ctx.params.id;
  return typeof ctx.payload.id === "string" ? ctx.payload.id : null;
}

function modelFieldsOf(content: Content | undefined, collection: string): string[] | null {
  const type = content?.model().types[collection];
  return type === undefined ? null : Object.keys(type.fields);
}

interface TrashedEntry {
  documentId: string;
  locale: string | null;
}

function trashedOf(ctx: Context, collection: string): TrashedEntry[] | null {
  const result = ctx.result;
  if (!isRecord(result) || !Array.isArray(result.entries)) return null;
  return result.entries.flatMap((entry): TrashedEntry[] =>
    isRecord(entry) && entry.type === collection && typeof entry.documentId === "string"
      ? [{ documentId: entry.documentId, locale: typeof entry.locale === "string" ? entry.locale : null }]
      : [],
  );
}

async function stillStored(
  revisions: Instance,
  collection: string,
  entry: TrashedEntry,
): Promise<Result<boolean, ContentError>> {
  if (revisions.content === undefined) return ok(false);
  const found = await revisions.content.get(
    collection,
    entry.documentId,
    entry.locale === null ? {} : { locale: entry.locale },
  );
  if (isErr(found)) return found;
  if (found.value === null) return ok(false);
  return ok(entry.locale === null || found.value._translations?.[entry.locale] === true);
}

function inModel<S>(revisions: Instance, verb: string, build: (collection: string) => S): (collection: string) => S {
  return (collection: string) => {
    if (revisions.content !== undefined && !Object.hasOwn(revisions.content.model().types, collection)) {
      const step = `revisions.${verb}:${collection}`;
      logWarn(
        revisions.logger,
        `revisions/default: ${step}: the content model has no type "${collection}"; the step keeps revisions under that name, which is right only for a collection outside the model`,
        { step, collection },
      );
    }
    return build(collection);
  };
}

function reportOf(
  content: Content | undefined,
  collection: string,
  revisionId: string,
  snapshot: Record<string, unknown>,
): RestoreReport | null {
  const fields = modelFieldsOf(content, collection);
  return fields === null ? null : restoreReportOf(revisionId, snapshot, fields);
}

function shownReport(
  kept: KeptFields | undefined,
  report: RestoreReport,
): RestoreReport & { notice?: typeof KEEPS_FIELDS } {
  if (kept === undefined) return report;
  const shown = (fields: readonly string[]): string[] => fields.filter((field) => !isKept(kept, field));
  return { ...report, dropped: shown(report.dropped), missing: shown(report.missing), notice: KEEPS_FIELDS };
}

function shownSummary<T extends RevisionSummary>(
  kept: KeptFields | undefined,
  { statusField }: Pick<RevisionsConfig, "statusField">,
  summary: T,
): T | Omit<T, "bytes"> {
  if (kept === undefined) return summary;
  const shown = withoutSize(summary);
  return isKept(kept, statusField) ? { ...shown, status: null, live: false } : shown;
}

function recordStep(revisions: Instance, collection: string, anonymous: string | null) {
  return async (ctx: Context) => {
    const document = documentOf(ctx.result);
    if (!document || typeof document.id !== "string")
      throw new Error(`revisions.record:${collection}: no document in result`);
    const fields = snapshotFields(document);
    const { status, live } = statusOf(revisions.config, fields);
    const entry: NewRevision = {
      collection,
      documentId: document.id,
      locale: localeOf(ctx, revisions.defaultLocale),
      fields,
      author: authorOf(ctx, anonymous),
      kind: ctx.revisionParent === undefined ? "save" : "restore",
      status,
      live,
      ...(ctx.revisionParent === undefined ? {} : { parentId: ctx.revisionParent }),
    };
    const recorded = await revisions.record(entry);
    if (isErr(recorded)) return ctx.fail(recorded.error);
    return ok(ctx);
  };
}

const PURGE_CHECK = "write-without-revision";

function purgesWithoutRevisionRemoval(manifest: WritePipelines): MissingWriteCompanion[] {
  const target = (spec: string): string =>
    parseStepArgument(spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : "").target;
  const recorded = new Set(
    manifest.pipelines.flatMap((pipeline) =>
      pipeline.steps.filter((step) => step.name === "revisions.record").map((step) => target(step.spec)),
    ),
  );
  const contentModules = new Set(
    manifest.modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name),
  );
  const out: MissingWriteCompanion[] = [];
  for (const pipeline of manifest.pipelines) {
    for (const step of pipeline.steps) {
      if (step.name !== "content.purgeTrash" || !contentModules.has(step.module) || !recorded.has(target(step.spec)))
        continue;
      if (
        pipeline.steps.some(
          (other) => other.name === "revisions.removeTrashed" && target(other.spec) === target(step.spec),
        )
      )
        continue;
      out.push({
        check: PURGE_CHECK,
        pipeline: pipeline.name,
        message: `pipeline "${pipeline.name}" runs ${step.spec} without revisions.removeTrashed:${target(step.spec)}; the revisions of what it deletes for good stay`,
        hint: `to delete those revisions as well, run revisions.removeTrashed:${target(step.spec)} before ${step.spec}`,
      });
    }
  }
  return out;
}

export default defineModule({
  name: "revisions/default",
  provides: [REVISIONS],
  requires: [PERSISTENCE],
  optional: [CONTENT],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    const content = deps.find(CONTENT);
    const model = content?.model();
    const conditions: { found: ConditionFields } = { found: new Map() };
    const revisions = await createRevisionsDefault(config, {
      db: maskedPersistence(deps.get(PERSISTENCE)),
      logger: deps.logger,
      keptEmptyTexts: (collection, locale) =>
        keptEmptyTexts(
          model?.types[collection]?.fields ?? {},
          locale,
          model?.defaultLocale,
          conditions.found.get(collection),
        ),
    });
    return {
      ...revisions,
      conditions,
      config,
      defaultLocale: content?.model().defaultLocale ?? NO_LOCALE,
      logger: deps.logger,
      ...(content === undefined ? {} : { content }),
    };
  },

  attach(revisions, kestrel) {
    const model = revisions.content?.model();
    if (model !== undefined)
      revisions.conditions.found = emptyTextConditions(model, conditionsOfManifest(kestrel.describe()));
    const missing = missingWriteCompanions(kestrel.describe(), "write-without-revision", {
      write: { step: "revisions.record", after: true, consequence: "a save through it records no revision" },
      remove: {
        step: "revisions.remove",
        after: false,
        consequence: "a delete through it leaves the document's revisions behind",
        purpose: "to delete them with the document",
        instead: ["content.trash"],
      },
      removeTranslation: {
        step: "revisions.removeTranslation",
        after: false,
        consequence: "the translation's revisions stay behind",
        purpose: "to delete them with the translation",
        instead: ["content.trashTranslation"],
      },
    });
    for (const warning of [
      ...missing,
      ...purgesWithoutRevisionRemoval(kestrel.describe()),
      ...unmergedCorrections(kestrel.describe(), "revisions/default"),
    ])
      kestrel.warn?.(warning);
    const bypasses = workingCopyProblems(kestrel.describe(), revisions.config.workingCopies);
    if (bypasses.length > 0) throw new Error(bypasses.join("\n"));
  },

  steps: (revisions) => ({
    saveCopy: saveCopyStep(revisions),
    readCopy: readCopyStep(revisions),
    applyCopy: applyCopyStep(revisions),
    dropCopy: dropCopyStep(revisions),
    keepLive: keepLiveStep(revisions),
    markCopies: markCopiesStep(revisions),
    listCopies: listCopiesStep(revisions),
    record: stepFactory((arg: string) => {
      const { target, raw } = parseStepArgument(arg);
      const unknown = Object.keys(raw).filter((key) => key !== "author");
      if (unknown.length > 0) {
        const step = `revisions.record:${arg}`;
        logWarn(
          revisions.logger,
          `revisions/default: ${step}: unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}; the step keeps revisions under the whole argument "${arg}" as before, and a later major refuses it at boot`,
          { step },
        );
        return inModel(revisions, "record", (collection: string) => recordStep(revisions, collection, null))(arg);
      }
      if (raw.author !== undefined && !/^[A-Za-z][\w.-]{0,63}$/.test(raw.author))
        throw new Error(
          `revisions.record:${arg}: author must be a name of letters, digits, ".", "_" or "-", at most 64 characters`,
        );
      return inModel(revisions, "record", (collection: string) =>
        recordStep(revisions, collection, raw.author ?? null),
      )(target);
    }),

    list: stepFactory(
      inModel(revisions, "list", (collection: string) => async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const limit = countOf(ctx, "limit");
        const offset = countOf(ctx, "offset");
        const page = await revisions.list(collection, ctx.params.id, localeOf(ctx, revisions.defaultLocale), {
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        });
        if (isErr(page)) return ctx.fail(page.error);
        return ok({
          ...ctx,
          result: {
            ...page.value,
            items: page.value.items.map((item) => shownSummary(ctx.keptFields, revisions.config, item)),
            ...withheldNotice(ctx.keptFields),
          },
        });
      }),
    ),

    read: stepFactory(
      inModel(revisions, "read", (collection: string) => async (ctx: Context) => {
        if (!ctx.params.id || !ctx.params.revisionId) return ctx.fail("VALIDATION", "missing id or revisionId");
        const revision = await revisions.read(collection, ctx.params.id, ctx.params.revisionId);
        if (isErr(revision)) return ctx.fail(revision.error);
        if (!revision.value)
          return ctx.fail(
            "NOT_FOUND",
            `revisions: no revision "${ctx.params.revisionId}" of ${collection}/${ctx.params.id}`,
          );
        const snapshot = revision.value.snapshot;
        const report = snapshot === null ? null : reportOf(revisions.content, collection, revision.value.id, snapshot);
        const { keptFields: kept } = ctx;
        const shown = {
          ...shownSummary(kept, revisions.config, revision.value),
          snapshot: snapshot === null ? null : withoutKept(kept, snapshot),
          ...withheldNotice(kept),
        };
        return ok({ ...ctx, result: report === null ? shown : { ...shown, restore: shownReport(kept, report) } });
      }),
    ),

    restore: stepFactory(
      inModel(revisions, "restore", (collection: string) => async (ctx: Context) => {
        if (!ctx.params.id || !ctx.params.revisionId) return ctx.fail("VALIDATION", "missing id or revisionId");
        const revision = await revisions.read(collection, ctx.params.id, ctx.params.revisionId);
        if (isErr(revision)) return ctx.fail(revision.error);
        if (!revision.value)
          return ctx.fail(
            "NOT_FOUND",
            `revisions: no revision "${ctx.params.revisionId}" of ${collection}/${ctx.params.id}`,
          );
        const snapshot = revision.value.snapshot;
        if (!snapshot)
          return ctx.fail(
            "CONFLICT",
            `revisions: revision "${revision.value.id}" was recorded without a snapshot and cannot be restored`,
            ctx.keptFields === undefined ? { bytes: revision.value.bytes } : {},
          );
        const report = reportOf(revisions.content, collection, revision.value.id, snapshot);
        const restored = withoutKept(
          ctx.keptFields,
          report === null ? snapshot : withoutDropped(snapshot, report.dropped),
        );
        const fields: Record<string, unknown> = {
          ...restored,
          ...(revision.value.locale === NO_LOCALE ? {} : { locale: revision.value.locale }),
        };
        return ok({
          ...ctx,
          body: fields,
          payload: fields,
          revisionParent: revision.value.id,
          undeclaredRestore: {},
          ...(report === null ? {} : { restoreReport: report }),
        });
      }),
    ),

    reportCopy: (ctx: Context) => reportCopyStep(ctx),
    reportRestore: async (ctx: Context) => {
      const { restoreReport: report, revisionParent, keptFields: kept, payload } = ctx;
      const undeclared = undeclaredRestored(
        ctx.undeclaredRestore,
        kept,
        typeof payload.locale === "string" ? payload.locale : undefined,
      );
      const previous = {
        ...(isRecord(ctx.result) ? ctx.result : {}),
        ...(undeclared === undefined ? {} : { [UNDECLARED_ANSWER]: undeclared }),
      };
      if (report === undefined && (kept === undefined || revisionParent === undefined))
        return ok(undeclared === undefined ? ctx : { ...ctx, result: previous });
      return ok({
        ...ctx,
        result: {
          ...previous,
          restore: shownReport(kept, report ?? { revisionId: revisionParent ?? "", dropped: [], missing: [] }),
        },
      });
    },

    label: stepFactory(
      inModel(revisions, "label", (collection: string) => async (sent: Context) => {
        const ctx = correctSentTexts(sent);
        if (!ctx.params.id || !ctx.params.revisionId) return ctx.fail("VALIDATION", "missing id or revisionId");
        const labelled = await revisions.label(collection, ctx.params.id, ctx.params.revisionId, labelOf(ctx));
        if (isErr(labelled)) return ctx.fail(labelled.error);
        return ok({
          ...ctx,
          result: withCorrections(ctx, shownSummary(ctx.keptFields, revisions.config, labelled.value)),
        });
      }),
    ),

    reassignAuthor: async (ctx: Context) => {
      const fromId = formerAuthorOf(ctx);
      if (fromId === null)
        return ctx.fail("VALIDATION", "revisions.reassignAuthor: no user id in params.id or the event payload");
      const to = ctx.verifiedUser;
      if (to === undefined)
        throw new Error(
          "revisions.reassignAuthor: no verifiedUser (boot's dataflow check already proved a preceding step provides it)",
        );
      if (to !== null && to.id === fromId)
        return ctx.fail("VALIDATION", "revisions.reassignAuthor: reassignTo must not be the former author");
      const changed = await revisions.reassignAuthor(fromId, to);
      if (isErr(changed)) return ctx.fail(changed.error);
      return ok({ ...ctx, result: { from: fromId, to, revisions: changed.value } });
    },

    prune: async (ctx: Context) => {
      const report = await revisions.prune();
      if (isErr(report)) return ctx.fail(report.error);
      return ok({ ...ctx, result: report.value });
    },

    remove: stepFactory(
      inModel(revisions, "remove", (collection: string) => async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const removed = await revisions.remove(collection, ctx.params.id);
        if (isErr(removed)) return ctx.fail(removed.error);
        return ok(ctx);
      }),
    ),

    removeTrashed: stepFactory(
      inModel(revisions, "removeTrashed", (collection: string) => async (ctx: Context) => {
        const entries = trashedOf(ctx, collection);
        if (entries === null)
          return ctx.fail(
            "VALIDATION",
            "revisions.removeTrashed runs after a select step of the trash, which names the entries in result.entries",
          );
        for (const entry of entries) {
          const kept = await stillStored(revisions, collection, entry);
          if (isErr(kept)) return ctx.fail(kept.error);
          if (kept.value) continue;
          const removed = await revisions.remove(collection, entry.documentId, entry.locale ?? undefined);
          if (isErr(removed)) return ctx.fail(removed.error);
        }
        return ok(ctx);
      }),
    ),

    removeTranslation: stepFactory(
      inModel(revisions, "removeTranslation", (collection: string) => async (ctx: Context) => {
        if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
        const removed = await revisions.remove(collection, ctx.params.id, localeOf(ctx, revisions.defaultLocale));
        if (isErr(removed)) return ctx.fail(removed.error);
        return ok(ctx);
      }),
    ),
  }),

  describe: (revisions) => ({
    saveCopy: (arg: string) => ({
      effect: "write" as const,
      summary: `Store the payload as the working copy of the ${parseStepArgument(arg).target} document in the locale of the run; the document stays as it is. A stale expectedUpdatedAt, the copy's own or the document's when none exists, answers 409 with the current copy. With rebaseOnto, the copy's base moves to the document as it is, once the caller merged against that state`,
      reads: ["params.id", "payload", "identity?"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      input: { type: "object", additionalProperties: true },
      query: SAVE_QUERY,
      output: correctedOutput(COPY_SCHEMA),
      errors: {
        400: `missing id or expectedUpdatedAt, a copy over maxSnapshotBytes (details.reason "tooLarge"), a field with more than ${JSON_DEPTH_LIMIT} lists and objects inside each other (details.reason "value-too-deep"), or a field the caller must not change (details.reason "kept-field", named in details.fields)`,
        404: "no such document",
        409: 'stale (details.reason "stale")',
      },
      atomicSafe: true,
    }),
    readCopy: (arg: string) => ({
      effect: "read" as const,
      summary: `The working copy of one ${parseStepArgument(arg).target} document and locale, or null; says whether the caller saved into it and names no one else. With base=true it adds base, the content the copy started from, or null when that revision is pruned or was too large to keep its content`,
      reads: ["params.id", "identity?"],
      writes: ["result"],
      query: READ_QUERY,
      output: READ_COPY,
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    applyCopy: (arg: string) => ({
      effect: "read" as const,
      summary: `Put the working copy into the body and payload, as restore does, and require the update behind it to find the document as the copy began from it. expectedUpdatedAt must be the copy's updatedAt as the caller read it; with distinctEditor, a person who saved into the copy is refused`,
      reads: ["params.id", "identity?"],
      writes: ["body", "payload", "query", "appliedCopy", "keptFields?"],
      query: EXPECTED_QUERY,
      errors: {
        400: "missing id or expectedUpdatedAt",
        404: `no working copy of this ${parseStepArgument(arg).target}`,
        409: 'stale (details.reason "stale", with the current copy, or with pageChanged and the snapshot the copy began from) or sameActor',
      },
      atomicSafe: true,
    }),
    dropCopy: (arg: string) =>
      parseStepArgument(arg).raw.absorb === "true"
        ? {
            effect: "write" as const,
            summary: `Behind a write of one ${parseStepArgument(arg).target} document: delete its working copy of the locale only when the write carries a field other than the status and copyUpdatedAt names the stored state of the copy, and add _workingCopy: true to the result while a copy exists`,
            reads: ["params.id", "payload", "result?"],
            writes: ["result?"],
            query: ABSORB_QUERY,
            extendsOutput: FLAGGED,
            errors: { 400: "missing id or a malformed version" },
            atomicSafe: true,
          }
        : {
            effect: "write" as const,
            summary: `Delete the working copy of one ${parseStepArgument(arg).target} document and locale: the state applyCopy put on the context, else the state expectedUpdatedAt names; without either nothing is deleted`,
            reads: ["params.id", "payload", "identity?", "appliedCopy?"],
            writes: [],
            query: EXPECTED_QUERY,
            errors: {
              400: "missing id, or neither an applied copy nor expectedUpdatedAt",
              409: "the copy was saved again since it was read",
            },
            atomicSafe: true,
          },
    keepLive: (arg: string) => ({
      effect: "read" as const,
      summary: `Refuse a write of ${parseStepArgument(arg).target} to a locale whose stored status is live, unless it sets the status alone to a value that is not live; with origin=import it lets the write pass, and a copy left behind then meets the conflict check when it is applied`,
      reads: ["params.id", "payload"],
      writes: [],
      query: KEEP_QUERY,
      errors: { 409: 'details.reason "workingCopy": the locale is live' },
      atomicSafe: true,
    }),
    markCopies: (arg: string) => ({
      effect: "read" as const,
      summary: `Add _workingCopy: true to the items of a ${parseStepArgument(arg).target} list that have a working copy in the locale of the run`,
      reads: ["result"],
      writes: ["result"],
      query: LOCALE_QUERY,
      extendsOutput: MARK,
      atomicSafe: true,
    }),
    listCopies: (arg: string) => ({
      effect: "read" as const,
      summary: `One page of the ${parseStepArgument(arg).target} documents that have a working copy in the locale of the run, most recently saved first, each with _workingCopy: true; the page and total count the copies`,
      reads: ["identity?"],
      writes: ["result"],
      query: {
        ...LOCALE_QUERY,
        limit: { type: "integer", minimum: 1, maximum: revisions.config.maxLimit },
        offset: { type: "integer", minimum: 0 },
      },
      output: PAGE,
      atomicSafe: true,
    }),
    record: (arg: string) => ({
      effect: "write" as const,
      summary: `Record the saved ${parseStepArgument(arg).target} document from the result as a revision; its parent is the head, or the revision a restore put on the context${parseStepArgument(arg).raw.author === undefined ? "" : `; a run without identity is recorded with the author "${parseStepArgument(arg).raw.author}"`}`,
      reads: ["result", "identity?", "revisionParent?"],
      writes: [],
      query: LOCALE_QUERY,
      errors: { 503: "the revision could not be written" },
      atomicSafe: true,
    }),
    list: (collection: string) => ({
      effect: "read" as const,
      summary: `Revisions of one ${collection} document and locale, newest first and without snapshots`,
      reads: ["params.id"],
      writes: ["result"],
      query: {
        ...LOCALE_QUERY,
        limit: { type: "integer", minimum: 1, maximum: revisions.config.maxLimit },
        offset: { type: "integer", minimum: 0 },
      },
      output: PAGE_SCHEMA,
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    read: (collection: string) => ({
      effect: "read" as const,
      summary: `One revision of a ${collection} document including its snapshot and, where the content model is known, the dry run of its restore under \`restore\``,
      reads: ["params.id", "params.revisionId"],
      writes: ["result"],
      output: REVISION_SCHEMA,
      errors: { 400: "missing id or revisionId", 404: "no such revision" },
      atomicSafe: true,
    }),
    restore: (collection: string) => ({
      effect: "read" as const,
      summary: `Put a ${collection} revision's snapshot into the body, so the steps behind it save it like any other write and branch the history at that revision; fields the model has dropped since are left out, and so are those the caller must not change, which keep the value they have`,
      reads: ["params.id", "params.revisionId"],
      writes: ["body", "payload", "revisionParent", "restoreReport?", "undeclaredRestore?"],
      errors: {
        400: "missing id or revisionId; the restored fields fail validation",
        404: "no such revision",
        409: "the revision carries no snapshot",
      },
      atomicSafe: true,
    }),
    reportRestore: {
      effect: "none",
      summary:
        "Add to the result what the restore of this run left out, as `restore`, where the content model is known, and what it brought back although the site no longer declares it, as `_undeclared`, where the steps that judge the fields ran with origin=revision",
      reads: ["restoreReport?", "revisionParent?", "undeclaredRestore?"],
      writes: ["result.restore?", "result._undeclared?"],
      extendsOutput: {
        type: "object",
        properties: { restore: RESTORE_SCHEMA, [UNDECLARED_ANSWER]: UNDECLARED_RESTORED },
        required: [],
      },
      atomicSafe: true,
    },
    reportCopy: {
      effect: "none",
      summary:
        "Say in _appliedCopy.notice of the result, to a caller that sees the document in part, that the working copy revisions.applyCopy put on the context went into the document with every field; the words are the same whether or not it differed in those the caller does not see",
      reads: ["appliedCopy?"],
      writes: ["result._appliedCopy?"],
      extendsOutput: APPLIED,
      atomicSafe: true,
    },
    label: (collection: string) => ({
      effect: "write" as const,
      summary: `Name a ${collection} revision, or clear its name with null; a labelled revision is never pruned`,
      reads: ["params.id", "params.revisionId"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      input: LABEL_SCHEMA,
      output: correctedOutput(SUMMARY_SCHEMA),
      errors: { 400: "missing id or revisionId", 404: "no such revision" },
      atomicSafe: true,
    }),
    reassignAuthor: {
      effect: "write",
      summary:
        "Replace the author of every revision written by the user in `params.id` or the event payload's `id`, with the canonical `{ id, name }` a preceding step's `verifiedUser` (e.g. `authn.verifyUser`) verified. Without a target, the anonymous author `{ id: null, name: null }`",
      reads: ["params.id", "payload", "verifiedUser"],
      writes: ["result"],
      input: { type: "object", additionalProperties: true },
      output: REASSIGN_SCHEMA,
      errors: { 400: "no user id, or the former author again" },
      atomicSafe: true,
    },
    prune: {
      effect: "write",
      summary: "Apply the retention rules to every recorded document and locale",
      reads: [],
      writes: ["result"],
      output: REPORT_SCHEMA,
      atomicSafe: true,
    },
    remove: (collection: string) => ({
      effect: "write" as const,
      summary: `Drop every revision of a ${collection} document, in every locale`,
      reads: ["params.id"],
      writes: [],
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
    removeTrashed: (collection: string) => ({
      effect: "write" as const,
      summary: `Drop the revisions of the ${collection} documents and locales a select step of the content trash put in result.entries, each unless the document, in that locale, is stored again`,
      reads: ["result"],
      writes: [],
      errors: { 400: "no selection before it" },
      atomicSafe: true,
    }),
    removeTranslation: (collection: string) => ({
      effect: "write" as const,
      summary: `Drop the revisions of one locale of a ${collection} document`,
      reads: ["params.id"],
      writes: [],
      query: LOCALE_QUERY,
      errors: { 400: "missing id" },
      atomicSafe: true,
    }),
  }),
});
