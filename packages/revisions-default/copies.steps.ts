import { isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { withCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctSentTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { contentFieldDefinition, keptEmptyTexts } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { depthRefusal } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import {
  heldFields,
  isKept,
  refusedSentFields,
  withheldNotice,
  WITHHELD_NOTICE,
  withoutKept,
  withoutKeptCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import type { ContentDocument, ContentError } from "@michaelthielemann/kestrel-contracts/content";
import type { RevisionsError } from "@michaelthielemann/kestrel-contracts/revisions";
import { first, stepFactory, type Context, type Step, type StepResult } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import type { Copies, WorkingCopy } from "./copies.ts";
import { isSameSnapshot, snapshotFields, withoutSize } from "./impl.ts";
import type { Instance } from "./module.ts";
import { NO_LOCALE } from "./module.ts";
import type { RevisionsReason } from "./reasons.ts";

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** The working copy `revisions.applyCopy` put on the context, as stored when it did; `revisions.dropCopy` removes exactly that state. */
      appliedCopy?: { updatedAt: number };
    }
  }
}

export const LOCALE_QUERY: Record<string, JsonSchema> = { locale: { type: "string" } };
export const EXPECTED_QUERY: Record<string, JsonSchema> = {
  ...LOCALE_QUERY,
  expectedUpdatedAt: {
    type: "integer",
    minimum: 0,
    description:
      "updatedAt of the working copy as read, or of the document when it has none; a different stored value answers 409",
  },
};
export const SAVE_QUERY: Record<string, JsonSchema> = {
  ...EXPECTED_QUERY,
  rebaseOnto: {
    type: "integer",
    minimum: 0,
    description:
      "updatedAt of the document the working copy was merged against; moves the base of the copy to that state, and a document that changed again answers 409",
  },
};
const COPY_VERSION: JsonSchema = {
  type: "integer",
  minimum: 0,
  description: "updatedAt of the working copy the written content was loaded from; only that stored state is dropped",
};
/** `keepLive` declares the version too, so that a malformed one is refused before the write behind it. */
export const KEEP_QUERY: Record<string, JsonSchema> = { ...LOCALE_QUERY, copyUpdatedAt: COPY_VERSION };
export const ABSORB_QUERY: Record<string, JsonSchema> = { ...LOCALE_QUERY, copyUpdatedAt: COPY_VERSION };
export const READ_QUERY: Record<string, JsonSchema> = {
  ...LOCALE_QUERY,
  base: { type: "boolean", description: "also answer the content the working copy started from" },
};
const COPY_PROPERTIES: Record<string, JsonSchema> = {
  collection: { type: "string" },
  documentId: { type: "string" },
  locale: { type: "string" },
  snapshot: { type: "object" },
  bytes: {
    type: "number",
    description:
      "Missing where the caller may not see every field, since the size of the whole tells what the others hold",
  },
  updatedAt: { type: "number" },
  baseUpdatedAt: { type: "number" },
  baseRevisionId: { type: ["string", "null"] },
  mine: { type: "boolean" },
};
export const COPY_SCHEMA: JsonSchema = {
  type: "object",
  properties: COPY_PROPERTIES,
  required: ["collection", "documentId", "locale", "snapshot", "updatedAt", "baseUpdatedAt", "baseRevisionId", "mine"],
};
export const COPY_OR_NULL: JsonSchema = { ...COPY_SCHEMA, type: ["object", "null"] };
export const READ_COPY: JsonSchema = {
  ...COPY_OR_NULL,
  properties: { ...COPY_PROPERTIES, base: { type: ["object", "null"] }, notice: WITHHELD_NOTICE },
};
export const FLAGGED: JsonSchema = { type: "object", properties: { _workingCopy: { type: "boolean" } }, required: [] };

const APPLIED_FIELDS = {
  code: "applied-fields",
  message: "The working copy was applied whole, with the fields this account may not see as it holds them.",
} as const;

/** What `revisions.reportCopy` adds to the answer. */
export const APPLIED: JsonSchema = {
  type: "object",
  properties: {
    _appliedCopy: {
      type: "object",
      description:
        "Present for a caller that sees the document in part: the working copy went into the document with every field, whether or not it differs in those the caller does not see",
      properties: {
        notice: {
          type: "object",
          properties: { code: { type: "string", enum: [APPLIED_FIELDS.code] }, message: { type: "string" } },
          required: ["code", "message"],
        },
      },
      required: ["notice"],
    },
  },
  required: [],
};
export const MARK: JsonSchema = {
  type: "object",
  properties: { items: { type: "array", items: FLAGGED } },
  required: [],
};
export const PAGE: JsonSchema = {
  type: "object",
  properties: {
    items: { type: "array", items: { ...FLAGGED, required: ["_workingCopy"] } },
    total: { type: "number" },
  },
  required: ["items", "total"],
};

function localeFrom(param: string | undefined, payload: unknown, fallback: string): string {
  return param ?? first(payload) ?? fallback;
}

function payloadFields(
  payload: Record<string, unknown>,
  query: Record<string, unknown>,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "locale") continue;
    const queryOnly = Object.hasOwn(query, key) && !Object.hasOwn(body, key) && query[key] === value;
    if (!queryOnly) data[key] = value;
  }
  return snapshotFields(data);
}

function expectedFrom(raw: unknown): { value: number | undefined } | "invalid" {
  if (raw === undefined) return { value: undefined };
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return { value: raw };
  const text = first(raw);
  return text !== undefined && /^\d+$/.test(text) ? { value: Number(text) } : "invalid";
}

function pageNumber(raw: unknown): number | undefined {
  const value = typeof raw === "number" ? raw : Number(first(raw) ?? Number.NaN);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function argumentOf(
  verb: string,
  arg: string,
  allowed: readonly string[],
): { collection: string; flags: Record<string, string> } {
  const { target, raw } = parseStepArgument(arg);
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
  if (unknown.length > 0)
    throw new Error(
      `revisions.${verb}:${arg}: unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}${allowed.length === 0 ? "" : `; the step knows ${allowed.join(", ")}`}`,
    );
  return { collection: target, flags: raw };
}

function listed(revisions: Instance, verb: string, arg: string, collection: string): Copies {
  if (revisions.copies === null || !revisions.config.workingCopies.includes(collection))
    throw new Error(`revisions.${verb}:${arg}: "${collection}" has no working copy; list it in workingCopies`);
  if (revisions.content === undefined)
    throw new Error(`revisions.${verb}:${arg}: working copies read the document, so a content@1 provider is required`);
  return revisions.copies;
}

function statusOnly(revisions: Instance, fields: Record<string, unknown>): boolean {
  const keys = Object.keys(fields);
  const { statusField, liveStatuses } = revisions.config;
  const value = fields[statusField];
  return keys.length === 1 && keys[0] === statusField && typeof value === "string" && !liveStatuses.includes(value);
}

function carriesContent(revisions: Instance, fields: Record<string, unknown>): boolean {
  return Object.keys(fields).some((key) => key !== revisions.config.statusField);
}

async function baseOf(
  revisions: Instance,
  collection: string,
  id: string,
  revisionId: string | null,
): Promise<Result<Record<string, unknown> | null, RevisionsError>> {
  if (revisionId === null) return ok(null);
  const base = await revisions.read(collection, id, revisionId);
  return isErr(base) ? base : ok(base.value?.snapshot ?? null);
}

async function stored(
  revisions: Instance,
  collection: string,
  id: string,
  locale: string,
): Promise<Result<ContentDocument | null, ContentError>> {
  if (revisions.content === undefined) return ok(null);
  return revisions.content.get(
    collection,
    id,
    revisions.defaultLocale === NO_LOCALE ? {} : { locale, fallback: false },
  );
}

function copyStep(
  revisions: Instance,
  verb: string,
  build: (collection: string, copies: Copies, flags: Record<string, string>) => Step,
  allowed: readonly string[] = [],
) {
  return stepFactory((arg: string) => {
    const { collection, flags } = argumentOf(verb, arg, allowed);
    if (flags.origin !== undefined && flags.origin !== "import")
      throw new Error(`revisions.${verb}:${arg}: origin must be "import"`);
    return build(collection, listed(revisions, verb, arg, collection), flags);
  });
}

function datesAsStored(
  revisions: Instance,
  collection: string,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const stored = { ...fields };
  for (const [name, raw] of Object.entries(revisions.content?.model().types[collection]?.fields ?? {})) {
    if (contentFieldDefinition(raw).type !== "date" || typeof stored[name] !== "string") continue;
    const checked = revisions.content?.validate(collection, { [name]: stored[name] }, "update");
    if (checked?.ok) stored[name] = checked.data[name];
  }
  return stored;
}

function shownCopy(kept: KeptFields | undefined, copy: WorkingCopy): WorkingCopy | Omit<WorkingCopy, "bytes"> {
  if (kept === undefined) return copy;
  return { ...withoutSize(copy), snapshot: withoutKept(kept, copy.snapshot) };
}

function shownRefusal<E extends KestrelError>(kept: KeptFields | undefined, error: E): E {
  if (kept === undefined || error.details === undefined) return error;
  const { bytes, copy, ...details } = error.details;
  if (bytes !== undefined)
    return {
      ...error,
      message: `revisions/default: the working copy is larger than the ${String(details.maxSnapshotBytes)} bytes allowed, and is not stored`,
      details,
    };
  if (!isRecord(copy) || !isRecord(copy.snapshot)) return error;
  return {
    ...error,
    details: {
      ...details,
      copy: Object.fromEntries(
        Object.entries({ ...copy, snapshot: withoutKept(kept, copy.snapshot) }).filter(([name]) => name !== "bytes"),
      ),
    },
  };
}

async function wholeCopy(
  revisions: Instance,
  copies: Copies,
  ctx: Context,
  at: { collection: string; id: string; where: string; rebased: boolean },
  document: ContentDocument | null,
  sent: Record<string, unknown>,
): Promise<Result<{ fields: Record<string, unknown>; parted: string[] }, RevisionsError>> {
  const { keptFields } = ctx;
  if (keptFields === undefined) return ok({ fields: sent, parted: [] });
  const names = Object.keys(revisions.content?.model().types[at.collection]?.fields ?? {});
  const copy = await copies.read(at.collection, at.id, at.where, null);
  if (isErr(copy)) return copy;
  const inDocument = heldFields(keptFields, names, document, sent);
  if (copy.value === null) return ok({ fields: { ...inDocument, ...sent }, parted: [] });
  const { snapshot, baseRevisionId } = copy.value;
  const inCopy = heldFields(keptFields, names, { ...inDocument, ...snapshot }, sent);
  if (!at.rebased) return ok({ fields: { ...inCopy, ...sent }, parted: [] });
  const base = await baseOf(revisions, at.collection, at.id, baseRevisionId);
  if (isErr(base)) return base;
  const model = revisions.content?.model();
  const keptEmpty = keptEmptyTexts(
    model?.types[at.collection]?.fields ?? {},
    at.where,
    model?.defaultLocale,
    revisions.conditions.found.get(at.collection),
  );
  const isSame = (name: string, one: unknown, other: unknown): boolean =>
    isSameSnapshot({ [name]: one ?? null }, { [name]: other ?? null }, keptEmpty);
  const changed = (name: string, value: unknown): boolean =>
    base.value === null || !isSame(name, value, base.value[name]);
  const changedInCopy = Object.entries(inCopy).filter(([name, value]) => changed(name, value));
  const parted = changedInCopy
    .filter(([name, value]) => !isSame(name, value, inDocument[name]) && changed(name, inDocument[name]))
    .map(([name]) => name);
  return ok({ fields: { ...inDocument, ...Object.fromEntries(changedInCopy), ...sent }, parted });
}

export function saveCopyStep(revisions: Instance) {
  return copyStep(
    revisions,
    "saveCopy",
    (collection, copies, flags) => async (sent) => {
      const ctx = correctSentTexts(sent);
      const id = ctx.params.id;
      if (!id) return ctx.fail("VALIDATION", "missing id");
      const expected = expectedFrom(ctx.query.expectedUpdatedAt);
      if (expected === "invalid" || expected.value === undefined)
        return ctx.fail(
          "VALIDATION",
          "revisions/default: expectedUpdatedAt must be the updatedAt of the working copy or document as read, a non-negative integer",
        );
      const rebase = expectedFrom(ctx.query.rebaseOnto);
      if (rebase === "invalid")
        return ctx.fail(
          "VALIDATION",
          "revisions/default: rebaseOnto must be the updatedAt of the document merged against, a non-negative integer",
        );
      const where = localeFrom(ctx.params.locale, ctx.payload.locale, revisions.defaultLocale);
      const refusal = refusedSentFields(
        ctx,
        collection,
        Object.keys(revisions.content?.model().types[collection]?.fields ?? {}),
      );
      if (refusal !== undefined) return ctx.fail(refusal);
      const given = payloadFields(ctx.payload, ctx.query, ctx.body);
      const tooDeep = depthRefusal("revisions/default", collection, given);
      if (tooDeep !== undefined) return ctx.fail(tooDeep);
      const current = await stored(revisions, collection, id, where);
      if (isErr(current)) return ctx.fail(current.error);
      const whole = await wholeCopy(
        revisions,
        copies,
        ctx,
        { collection, id, where, rebased: rebase.value !== undefined },
        current.value,
        datesAsStored(revisions, collection, given),
      );
      if (isErr(whole)) return ctx.fail(whole.error);
      const { fields, parted } = whole.value;
      const head = await revisions.head(collection, id, where);
      if (isErr(head)) return ctx.fail(head.error);
      const saved = await copies.save({
        collection,
        documentId: id,
        locale: where,
        fields,
        actorId: ctx.identity?.id ?? null,
        expectedUpdatedAt: expected.value,
        documentUpdatedAt:
          current.value === null || typeof current.value.updatedAt !== "number" ? null : current.value.updatedAt,
        headRevisionId: head.value,
        trackEditors: flags.distinctEditor === "true",
        ...(rebase.value === undefined ? {} : { rebaseOnto: rebase.value }),
      });
      if (isErr(saved)) return ctx.fail(shownRefusal(ctx.keptFields, saved.error));
      if (parted.length > 0) {
        logWarn(
          revisions.logger,
          "revisions/default: a working copy keeps its own value in fields its editor may not see, while the changed document holds another one",
          {
            collection,
            documentId: id,
            locale: where,
            fields: parted,
            hint: "compare both with an account that sees every field before the copy is applied",
          },
        );
      }
      return ok({
        ...ctx,
        result: withCorrections(withoutKeptCorrections(ctx), shownCopy(ctx.keptFields, saved.value)),
      });
    },
    ["distinctEditor"],
  );
}

export function readCopyStep(revisions: Instance) {
  return copyStep(revisions, "readCopy", (collection, copies) => async (ctx) => {
    if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
    const copy = await copies.read(
      collection,
      ctx.params.id,
      localeFrom(ctx.params.locale, ctx.payload.locale, revisions.defaultLocale),
      ctx.identity?.id ?? null,
    );
    if (isErr(copy)) return ctx.fail(copy.error);
    if (copy.value === null) return ok({ ...ctx, result: null });
    const shown = { ...shownCopy(ctx.keptFields, copy.value), ...withheldNotice(ctx.keptFields) };
    if (String(ctx.query.base) !== "true") return ok({ ...ctx, result: shown });
    const base = await baseOf(revisions, collection, ctx.params.id, copy.value.baseRevisionId);
    if (isErr(base)) return ctx.fail(base.error);
    return ok({
      ...ctx,
      result: { ...shown, base: base.value === null ? null : withoutKept(ctx.keptFields, base.value) },
    });
  });
}

export function applyCopyStep(revisions: Instance) {
  return copyStep(
    revisions,
    "applyCopy",
    (collection, copies, flags) => async (ctx) => {
      const id = ctx.params.id;
      if (!id) return ctx.fail("VALIDATION", "missing id");
      const expected = expectedFrom(ctx.query.expectedUpdatedAt);
      if (expected === "invalid" || expected.value === undefined)
        return ctx.fail(
          "VALIDATION",
          "revisions/default: expectedUpdatedAt must be the updatedAt of the working copy as read, a non-negative integer",
        );
      const where = localeFrom(ctx.params.locale, ctx.payload.locale, revisions.defaultLocale);
      const caller = ctx.identity?.id ?? null;
      const copy = await copies.read(collection, id, where, caller);
      if (isErr(copy)) return ctx.fail(copy.error);
      if (copy.value === null)
        return ctx.fail("NOT_FOUND", `revisions: no working copy of ${collection}/${id} (${where})`);
      if (copy.value.updatedAt !== expected.value)
        return ctx.fail("CONFLICT", "revisions/default: the working copy changed since it was read", {
          reason: "stale" satisfies RevisionsReason,
          updatedAt: copy.value.updatedAt,
          copy: shownCopy(ctx.keptFields, copy.value),
        });
      if (flags.distinctEditor === "true") {
        const saved = caller === null ? null : await copies.savedBy(collection, id, where, caller);
        if (saved !== null && isErr(saved)) return ctx.fail(saved.error);
        if (saved !== null && saved.value)
          return ctx.fail("CONFLICT", "revisions/default: the person who saved into the working copy cannot apply it", {
            reason: "sameActor" satisfies RevisionsReason,
          });
      }
      const page = await stored(revisions, collection, id, where);
      if (isErr(page)) return ctx.fail(page.error);
      if (page.value !== null && page.value.updatedAt !== copy.value.baseUpdatedAt) {
        const base = await baseOf(revisions, collection, id, copy.value.baseRevisionId);
        if (isErr(base)) return ctx.fail(base.error);
        return ctx.fail("CONFLICT", "revisions/default: the page changed since the working copy was started", {
          reason: "stale" satisfies RevisionsReason,
          pageChanged: true,
          updatedAt: page.value.updatedAt,
          base: base.value === null ? null : withoutKept(ctx.keptFields, base.value),
        });
      }
      const fields: Record<string, unknown> = {
        ...copy.value.snapshot,
        ...(where === NO_LOCALE ? {} : { locale: where }),
      };
      return ok({
        ...ctx,
        ...(ctx.keptFields === undefined ? {} : { keptFields: { ...ctx.keptFields, whole: true as const } }),
        body: fields,
        payload: fields,
        query: { ...ctx.query, expectedUpdatedAt: copy.value.baseUpdatedAt },
        appliedCopy: { updatedAt: copy.value.updatedAt },
      });
    },
    ["distinctEditor"],
  );
}

export function dropCopyStep(revisions: Instance) {
  return copyStep(
    revisions,
    "dropCopy",
    (collection, copies, flags) => async (ctx) => {
      const id = ctx.params.id;
      if (!id) return ctx.fail("VALIDATION", "missing id");
      const where = localeFrom(ctx.params.locale, ctx.payload.locale, revisions.defaultLocale);
      if (flags.absorb === "true") {
        const version = expectedFrom(ctx.query.copyUpdatedAt);
        if (version === "invalid")
          return ctx.fail(
            "VALIDATION",
            "revisions/default: copyUpdatedAt must be the updatedAt of the working copy that was loaded, a non-negative integer",
          );
        if (version.value !== undefined && carriesContent(revisions, payloadFields(ctx.payload, ctx.query, ctx.body))) {
          const dropped = await copies.drop(collection, id, where, version.value);
          if (isErr(dropped)) return ctx.fail(dropped.error);
        }
        const left = await copies.pending(collection, where, [id]);
        if (isErr(left)) return ctx.fail(left.error);
        return ok(
          left.value.has(id) && isRecord(ctx.result) ? { ...ctx, result: { ...ctx.result, _workingCopy: true } } : ctx,
        );
      }
      const expected = expectedFrom(ctx.query.expectedUpdatedAt);
      if (expected === "invalid")
        return ctx.fail(
          "VALIDATION",
          "revisions/default: expectedUpdatedAt must be the updatedAt of the working copy as read, a non-negative integer",
        );
      const state = ctx.appliedCopy?.updatedAt ?? expected.value;
      if (state === undefined)
        return ctx.fail(
          "VALIDATION",
          "revisions/default: expectedUpdatedAt must name the updatedAt of the working copy to discard",
        );
      const dropped = await copies.drop(collection, id, where, state);
      if (isErr(dropped)) return ctx.fail(dropped.error);
      if (dropped.value === 0) {
        const now = await copies.read(collection, id, where, ctx.identity?.id ?? null);
        if (isErr(now)) return ctx.fail(now.error);
        if (now.value !== null)
          return ctx.fail("CONFLICT", "revisions/default: the working copy changed since it was read", {
            reason: "stale" satisfies RevisionsReason,
            updatedAt: now.value.updatedAt,
            copy: shownCopy(ctx.keptFields, now.value),
          });
      }
      return ok(ctx);
    },
    ["absorb"],
  );
}

/** The step `revisions.reportCopy`: tells a caller that sees the document in part that an applied working copy went in whole. */
export async function reportCopyStep(ctx: Context): Promise<StepResult> {
  if (ctx.appliedCopy === undefined || ctx.keptFields === undefined) return ok(ctx);
  return ok({
    ...ctx,
    result: { ...(isRecord(ctx.result) ? ctx.result : {}), _appliedCopy: { notice: APPLIED_FIELDS } },
  });
}

export function keepLiveStep(revisions: Instance) {
  return copyStep(
    revisions,
    "keepLive",
    (collection, _copies, flags) => async (ctx) => {
      if (flags.origin === "import") return ok(ctx);
      const id = ctx.params.id;
      if (!id) return ok(ctx);
      const where = localeFrom(ctx.params.locale, ctx.payload.locale, revisions.defaultLocale);
      const current = await stored(revisions, collection, id, where);
      if (isErr(current)) return ctx.fail(current.error);
      const status = current.value?.[revisions.config.statusField];
      if (typeof status !== "string" || !revisions.config.liveStatuses.includes(status)) return ok(ctx);
      if (statusOnly(revisions, payloadFields(ctx.payload, ctx.query, ctx.body))) return ok(ctx);
      return ctx.fail(
        "CONFLICT",
        `revisions/default: the ${where} version of ${collection}/${id} is live; its content changes by applying a working copy`,
        {
          reason: "workingCopy" satisfies RevisionsReason,
          ...(isKept(ctx.keptFields, revisions.config.statusField) ? {} : { status }),
        },
      );
    },
    ["origin"],
  );
}

export function markCopiesStep(revisions: Instance) {
  return copyStep(revisions, "markCopies", (collection, copies) => async (ctx) => {
    const result = ctx.result;
    if (!isRecord(result) || !Array.isArray(result.items)) return ok(ctx);
    const listed: unknown[] = result.items;
    const ids = listed.flatMap((item) => (isRecord(item) && typeof item.id === "string" ? [item.id] : []));
    const pending = await copies.pending(
      collection,
      localeFrom(ctx.params.locale, ctx.payload.locale, revisions.defaultLocale),
      ids,
    );
    if (isErr(pending)) return ctx.fail(pending.error);
    const items = listed.map((item) =>
      isRecord(item) && typeof item.id === "string" && pending.value.has(item.id)
        ? { ...item, _workingCopy: true }
        : item,
    );
    return ok({ ...ctx, result: { ...result, items } });
  });
}

export function listCopiesStep(revisions: Instance) {
  return copyStep(revisions, "listCopies", (collection, copies) => async (ctx) => {
    const limit = pageNumber(ctx.payload.limit);
    const offset = pageNumber(ctx.payload.offset);
    const where = localeFrom(ctx.params.locale, ctx.payload.locale, revisions.defaultLocale);
    const page = await copies.list(collection, where, ctx.identity?.id ?? null, {
      limit: Math.min(limit ?? revisions.config.maxLimit, revisions.config.maxLimit),
      ...(offset === undefined ? {} : { offset }),
    });
    if (isErr(page)) return ctx.fail(page.error);
    const items: Record<string, unknown>[] = [];
    for (const copy of page.value.items) {
      const current = await stored(revisions, collection, copy.documentId, where);
      if (isErr(current)) return ctx.fail(current.error);
      if (current.value !== null) items.push({ ...current.value, _workingCopy: true });
    }
    return ok({ ...ctx, result: { items, total: page.value.total } });
  });
}
