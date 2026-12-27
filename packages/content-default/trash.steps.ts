import {
  BREAK_REFERENCES,
  REFERENCES_CONSENT_PER_ID,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { first, stepFactory, type Context, type Step } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { GAP_LIMIT, incompleteCause, type Incomplete } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { pointerTo } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { UNDECLARED_ANSWER, undeclaredRestored } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { isKept, withheldNotice, withoutKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import {
  LANGUAGE_REMOVED,
  languageRemovedFix,
  REPLACED_ANSWER,
  withoutOmissions,
  type ReplacedChoice,
} from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import { LEFT_ANSWER, NOT_NAMED } from "./complete.step.ts";
import {
  addressOf,
  createJudge,
  judged,
  restoredAs,
  statusOf,
  type JudgingInstance,
  type Status,
} from "./complete.judge.ts";
import { joinedOmissions, refusedOmissions } from "./trash.omit.ts";
import type { PlacedEntry } from "./trash.places.ts";
import { TRASH_MAX_IDS, type ContentTrash, type TrashActor, type TrashEntry } from "./trash.ts";
import type { ContentReason } from "./reasons.ts";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";

type Instance = JudgingInstance & { maxLimit: number; defaultLimit: number };

const KINDS = ["document", "translation"] as const;
export const IDS_REFUSAL = `body.ids must list 1 to ${String(TRASH_MAX_IDS)} entry ids`;

interface TrashArgument {
  type: string;
  kind: (typeof KINDS)[number] | undefined;
  live: { field: string; value: string } | undefined;
  status: Status | undefined;
  address: string | undefined;
  always: boolean;
}

function argumentOf(content: Instance, verb: string, arg: string, keys: readonly string[]): TrashArgument {
  const { target, raw } = parseStepArgument(arg);
  const step = `content.${verb}:${arg}`;
  const model = content.model();
  const definition = Object.hasOwn(model.types, target) ? model.types[target] : undefined;
  if (definition === undefined)
    throw new KestrelBootError(
      "content/default",
      `${step}: the content model has no type "${target}"`,
      "step-argument",
    );
  if (definition.kind !== "multi")
    throw new KestrelBootError(
      "content/default",
      `${step}: "${target}" is a single type, which has no trash`,
      "step-argument",
    );
  const unknown = Object.keys(raw).filter((key) => !keys.includes(key));
  if (unknown.length > 0)
    throw new KestrelBootError(
      "content/default",
      `${step}: unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}${keys.length > 0 ? `; the arguments after the type are ${keys.join(", ")}` : ""}`,
      "step-argument",
    );
  const kind = KINDS.find((candidate) => candidate === raw.kind);
  if (raw.kind !== undefined && kind === undefined)
    throw new KestrelBootError("content/default", `${step}: kind must be ${KINDS.join(" or ")}`, "step-argument");
  if ((raw.liveField === undefined) !== (raw.live === undefined))
    throw new KestrelBootError("content/default", `${step}: liveField and live go together`, "step-argument");
  if (raw.always !== undefined && raw.always !== "true")
    throw new KestrelBootError("content/default", `${step}: always must be true`, "step-argument");
  if (raw.always !== undefined && raw.liveField !== undefined)
    throw new KestrelBootError("content/default", `${step}: always and liveField exclude each other`, "step-argument");
  if (raw.liveField !== undefined && !Object.hasOwn(definition.fields, raw.liveField))
    throw new KestrelBootError(
      "content/default",
      `${step}: "${target}" has no field "${raw.liveField}"`,
      "step-argument",
    );
  if (raw.initial !== undefined && raw.liveField === undefined)
    throw new KestrelBootError("content/default", `${step}: initial needs liveField and live`, "step-argument");
  const refuse = (cause: string): never => {
    throw new KestrelBootError("content/default", `${step}: ${cause}`, "step-argument");
  };
  const status =
    raw.liveField === undefined || raw.live === undefined || raw.initial === undefined
      ? undefined
      : statusOf(model, target, { field: raw.liveField, live: raw.live, initial: raw.initial }, refuse);
  const address = raw.address === undefined ? undefined : addressOf(model, target, raw.address, refuse);
  if (content.trash === undefined)
    throw new KestrelBootError(
      "content/default",
      `${step}: the module has no trash; set trashRetentionDays in its config`,
      "step-argument",
    );
  return {
    type: target,
    kind,
    status,
    address,
    always: raw.always === "true",
    live: raw.liveField === undefined || raw.live === undefined ? undefined : { field: raw.liveField, value: raw.live },
  };
}

function trashOf(content: Instance): ContentTrash {
  if (content.trash === undefined)
    throw new Error("content/default: no trash; the step factory checks trashRetentionDays at boot");
  return content.trash;
}

function actorOf(identity: Context["identity"]): TrashActor {
  if (identity === undefined) return { id: null, name: null };
  const { username, name } = identity.claims;
  return { id: identity.id, name: typeof username === "string" ? username : typeof name === "string" ? name : null };
}

function idsOf(body: Context["body"], payload: Context["payload"]): string[] | null {
  const raw = body.ids ?? payload.ids;
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > TRASH_MAX_IDS ||
    !raw.every((id) => typeof id === "string" && id !== "")
  )
    return null;
  return raw.filter((id): id is string => typeof id === "string");
}

function countOf(payload: Context["payload"], key: "limit" | "offset"): number | undefined {
  const raw = payload[key];
  if (raw === undefined || raw === "") return undefined;
  const value = typeof raw === "number" ? raw : Number(first(raw) ?? Number.NaN);
  return Number.isInteger(value) ? value : Number.NaN;
}

function confirmed(raw: Context["query"][string]): boolean {
  return first(raw) === "true";
}

function selectionOf(result: Context["result"]): { entries: unknown[]; skipped: unknown[] } | null {
  if (!isRecord(result) || !Array.isArray(result.entries)) return null;
  return { entries: result.entries, skipped: Array.isArray(result.skipped) ? result.skipped : [] };
}

function trashed(content: Instance, verb: string, run: (type: string, trash: ContentTrash) => Step) {
  return stepFactory((arg: string) => {
    const { type } = argumentOf(content, verb, arg, []);
    return run(type, trashOf(content));
  });
}

export function trashStep(content: Instance) {
  return trashed(content, "trash", (type, trash) => async (ctx) => {
    if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
    const kept = await trash.trash(type, ctx.params.id, actorOf(ctx.identity));
    if (isErr(kept)) return ctx.fail(kept.error);
    return ok(ctx);
  });
}

export function trashTranslationStep(content: Instance) {
  return trashed(content, "trashTranslation", (type, trash) => async (ctx) => {
    if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
    const locale = ctx.params.locale ?? first(ctx.payload.locale);
    if (locale === undefined) return ctx.fail("VALIDATION", "missing locale");
    const kept = await trash.trashTranslation(type, ctx.params.id, locale, actorOf(ctx.identity));
    if (isErr(kept)) return ctx.fail(kept.error);
    return ok(ctx);
  });
}

export function listTrashStep(content: Instance) {
  return trashed(content, "listTrash", (type, trash) => async (ctx) => {
    const limit = countOf(ctx.payload, "limit");
    const offset = countOf(ctx.payload, "offset");
    if (limit !== undefined && (!(limit >= 1) || limit > content.maxLimit))
      return ctx.fail("VALIDATION", `content/default: limit must be an integer from 1 to ${String(content.maxLimit)}`);
    if (offset !== undefined && !(offset >= 0))
      return ctx.fail("VALIDATION", "content/default: offset must be a non-negative integer");
    const page = await trash.list(type, {
      limit: limit ?? content.defaultLimit,
      ...(offset === undefined ? {} : { offset }),
    });
    if (isErr(page)) return ctx.fail(page.error);
    const items = page.value.items.map((item) => ({ ...item, fields: withoutKept(ctx.keptFields, item.fields) }));
    return ok({
      ...ctx,
      result: { ...page.value, items, recordsActor: trash.recordsActor, ...withheldNotice(ctx.keptFields) },
    });
  });
}

export function loadTrashStep(content: Instance) {
  return stepFactory((arg: string) => {
    const { type, kind } = argumentOf(content, "loadTrash", arg, ["kind"]);
    const trash = trashOf(content);
    return async (ctx: Context) => {
      const entryId = ctx.params.entry;
      if (!entryId) return ctx.fail("VALIDATION", "missing entry");
      const read = await trash.find(type, entryId);
      if (isErr(read)) return ctx.fail(read.error);
      const entry = read.value;
      if (entry === null || entry.type !== type || (kind !== undefined && entry.kind !== kind))
        return ctx.fail("NOT_FOUND", `the trash of ${type} has no ${kind ?? "entry"} "${entryId}"`);
      const { locale: language } = entry;
      if (entry.kind === "translation" && language !== null && !(content.model().locales ?? []).includes(language)) {
        return ctx.fail(
          failure(
            "CONFLICT",
            `${type}/${entry.documentId} is a translation into "${language}", a language the site no longer has`,
            {
              details: { reason: LANGUAGE_REMOVED satisfies ContentReason, locale: language },
              hint: languageRemovedFix(language),
            },
          ),
        );
      }
      const places = await trash.place(entry);
      if (isErr(places)) return ctx.fail(places.error);
      const { locale } = places.value;
      const fields = { ...places.value.fields, ...(locale === null ? {} : { locale }) };
      return ok({
        ...ctx,
        ...(ctx.keptFields === undefined ? {} : { keptFields: { ...ctx.keptFields, whole: true as const } }),
        params: { ...ctx.params, entry: entry.id, id: entry.documentId },
        body: fields,
        payload: fields,
        unofferedRestore: [],
        undeclaredRestore: {},
        restoreOmissions: places.value.omissions,
      });
    };
  });
}

async function holderOf(
  content: Instance,
  entry: TrashEntry,
  { fields, locale }: PlacedEntry,
): Promise<string | undefined> {
  for (const [field, raw] of Object.entries(content.model().types[entry.type]?.fields ?? {})) {
    const value = fields[field];
    if (value === undefined || value === null || !contentFieldDefinition(raw).unique) continue;
    const page = await content.list(
      entry.type,
      { [field]: value },
      locale === null ? { limit: 2 } : { limit: 2, locale },
    );
    const other = isErr(page) ? undefined : page.value.items.find((doc) => doc.id !== entry.documentId);
    if (other !== undefined) return other.id;
  }
  return undefined;
}

const withoutPath = (check: ImportCheck): ImportCheck =>
  check.path === undefined ? check : { ...check, path: { ...check.path, path: null } };

function conflictCause(check: ImportCheck, holder: string | undefined): string {
  if (check.reason !== "path") return `${holder ?? "another entry"} holds a value that must be unique`;
  const path = check.path?.path;
  const named = typeof path === "string" ? `path ${path}` : "its public path";
  const conflict = check.path?.conflict;
  if (conflict?.reason === "taken") return `${named} is taken by ${conflict.id ?? "another entry"}; free the path`;
  if (conflict?.reason === "reserved") return `${named} lies under a reserved path; only another slug helps`;
  if (conflict?.reason === "locale") return `${named} starts with a locale code; only another slug helps`;
  return `${named} cannot be used; only another slug helps`;
}

export function requireRestorableStep(content: Instance) {
  return stepFactory((arg: string) => {
    const { type, live, status, address, always } = argumentOf(content, "requireRestorable", arg, [
      "liveField",
      "live",
      "initial",
      "always",
      "address",
    ]);
    const trash = trashOf(content);
    const judge =
      status === undefined && !always
        ? undefined
        : createJudge(content, { type, ...(status === undefined ? {} : { status }), address });
    return async (ctx: Context) => {
      const entryId = ctx.params.entry;
      if (!entryId) return ctx.fail("VALIDATION", "missing entry");
      const read = await trash.read(entryId);
      if (isErr(read)) return ctx.fail(read.error);
      const entry: TrashEntry | null = read.value;
      if (entry === null || entry.type !== type)
        return ctx.fail("NOT_FOUND", `the trash of ${type} has no entry "${entryId}"`);
      const places = await trash.place(entry);
      if (isErr(places)) return ctx.fail(places.error);
      const { keptFields: kept, importCheck = { status: "new" } } = ctx;
      const omissions = joinedOmissions(places.value.omissions, ctx.restoreOmissions);
      const check: ImportCheck =
        kept === undefined || (address !== undefined && !isKept(kept, address))
          ? importCheck
          : withoutPath(importCheck);
      if (entry.kind === "document" && check.existingId === entry.documentId) {
        return ctx.fail("CONFLICT", `${type}/${entry.documentId} cannot be restored: it exists again`, {
          reason: "exists" satisfies ContentReason,
          existingId: entry.documentId,
        });
      }
      if (check.status === "conflict") {
        const holder =
          check.reason !== "path" && check.existingId === entry.documentId
            ? await holderOf(content, entry, places.value)
            : check.existingId;
        return ctx.fail("CONFLICT", `${type}/${entry.documentId} cannot be restored: ${conflictCause(check, holder)}`, {
          reason: check.reason ?? "conflict",
          ...(holder === undefined ? {} : { existingId: holder }),
          ...(typeof check.path?.path === "string" ? { path: check.path.path } : {}),
          ...(check.path?.conflict ? { pathReason: check.path.conflict.reason } : {}),
          ...(check.path?.conflict?.id === undefined ? {} : { holderId: check.path.conflict.id }),
        });
      }
      if (entry.kind === "document" && check.status !== "new") {
        const same = check.existingId === undefined;
        return ctx.fail(
          "CONFLICT",
          `${type}/${entry.documentId} cannot be restored: ${same ? "it exists again" : `${String(check.existingId)} holds a value that must be unique`}`,
          {
            reason: (same ? "exists" : "unique") satisfies ContentReason,
            existingId: check.existingId ?? entry.documentId,
          },
        );
      }
      const refusal = refusedOmissions(ctx, entry, omissions);
      if (refusal !== undefined) return ctx.fail(refusal);
      const fields = withoutOmissions(places.value.fields, omissions);
      const holdsLive = (fields: Record<string, unknown>) =>
        always || (live !== undefined && fields[live.field] === live.value);
      if ((always || live !== undefined) && !confirmed(ctx.query.confirmed)) {
        let comesBackLive = holdsLive(fields);
        if (!comesBackLive && entry.kind === "translation") {
          const stored = await content.get(type, entry.documentId);
          comesBackLive = isErr(stored) ? false : stored.value !== null && holdsLive(stored.value);
        }
        if (comesBackLive) {
          const stored = await content.stored(type, entry.documentId);
          if (isErr(stored)) return ctx.fail(stored.error);
          const judgement = judged(
            () =>
              judge?.judge({
                saved: places.value.locale ?? content.model().defaultLocale,
                stored: stored.value,
                given: fields,
                keptFields: kept,
              }),
            { keptFields: kept },
          );
          if (isErr(judgement)) return ctx.fail(judgement.error);
          const { incomplete = null, shown = null } = judgement.value ?? {};
          const written = incomplete === null ? undefined : restoredAs(status, stored.value);
          const cause =
            shown === null ? "a required field is empty that this account may not see" : incompleteCause(shown);
          const state =
            written === undefined || (status !== undefined && isKept(kept, status.field)) ? undefined : written;
          const what =
            written !== undefined
              ? `was live and comes back ${state === undefined ? "offline" : `in the state ${state}`}: ${cause}`
              : `is live and comes back live${incomplete === null ? "" : `, although ${cause}`}`;
          return ctx.fail("CONFLICT", `${type}/${entry.documentId} ${what}; restore it with confirmed=true`, {
            reason: "confirm" satisfies ContentReason,
            ...(live === undefined || isKept(kept, live.field) ? {} : { field: live.field, value: live.value }),
            ...(state === undefined ? {} : { written: state }),
            ...(incomplete === null ? {} : (shown ?? NOT_NAMED)),
          });
        }
      }
      return ok(
        omissions.length === 0
          ? ctx
          : { ...ctx, body: withoutOmissions(ctx.body, omissions), payload: withoutOmissions(ctx.payload, omissions) },
      );
    };
  });
}

function unofferedIn(
  model: ContentModel,
  type: string,
  held: Readonly<Record<string, unknown>>,
  written: Readonly<Record<string, unknown>>,
  inside: readonly string[],
  locale: string | undefined,
  kept: KeptFields | undefined,
): Incomplete | undefined {
  const paths = Object.entries(model.types[type]?.fields ?? {}).flatMap(([name, raw]) => {
    if (isKept(kept, name)) return [];
    const { type: kind, options = [] } = contentFieldDefinition(raw);
    const pointer = pointerTo(name);
    const value = held[name] === written[name] ? written[name] : undefined;
    if (kind === "enum" && typeof value === "string" && !options.includes(value)) return [pointer];
    return inside.filter((path) => path === pointer || path.startsWith(`${pointer}/`));
  });
  if (paths.length === 0) return undefined;
  const language = locale === undefined ? {} : { locale };
  return {
    ...language,
    gaps: [{ ...language, paths: paths.slice(0, GAP_LIMIT), total: paths.length }],
    total: paths.length,
  };
}

function replacedIn(
  model: ContentModel,
  type: string,
  held: Readonly<Record<string, unknown>>,
  written: Readonly<Record<string, unknown>>,
  locale: string | undefined,
  kept: KeptFields | undefined,
): ReplacedChoice[] {
  return Object.entries(model.types[type]?.fields ?? {}).flatMap(([name, raw]) => {
    const { type: kind, options = [] } = contentFieldDefinition(raw);
    const [was, is] = [held[name], written[name]];
    if (
      kind !== "enum" ||
      isKept(kept, name) ||
      typeof was !== "string" ||
      typeof is !== "string" ||
      was === is ||
      options.includes(was)
    )
      return [];
    return [{ ...(locale === undefined ? {} : { locale }), path: pointerTo(name), value: was, written: is }];
  });
}

export function dropTrashStep(content: Instance) {
  return stepFactory((arg: string) => {
    const { type } = argumentOf(content, "dropTrash", arg, []);
    const trash = trashOf(content);
    return async (ctx: Context) => {
      const entryId = ctx.params.entry;
      if (!entryId) return ctx.fail("VALIDATION", "missing entry");
      const read = await trash.read(entryId);
      if (isErr(read)) return ctx.fail(read.error);
      if (read.value === null || read.value.type !== type)
        return ctx.fail("NOT_FOUND", `the trash of ${type} has no entry "${entryId}"`);
      const places = await trash.place(read.value);
      if (isErr(places)) return ctx.fail(places.error);
      const refusal = refusedOmissions(ctx, read.value, joinedOmissions(places.value.omissions, ctx.restoreOmissions));
      if (refusal !== undefined) return ctx.fail(refusal);
      const written = await trash.writeBack(read.value, places.value);
      if (isErr(written)) return ctx.fail(written.error);
      const stated = await trash.restoreStamps(read.value, places.value.fields);
      if (isErr(stated)) return ctx.fail(stated.error);
      const dropped = await trash.drop(entryId);
      if (isErr(dropped)) return ctx.fail(dropped.error);
      const left = { ...ctx, detachedTranslations: dropped.value };
      const language = places.value.locale ?? content.model().defaultLocale;
      const stored = isRecord(ctx.result) ? ctx.result : {};
      const { fields } = places.value;
      const unoffered = unofferedIn(
        content.model(),
        type,
        fields,
        stored,
        ctx.unofferedRestore ?? [],
        language,
        ctx.keptFields,
      );
      const replaced = replacedIn(content.model(), type, fields, stored, language, ctx.keptFields);
      const undeclared = undeclaredRestored(ctx.undeclaredRestore, ctx.keptFields, language);
      if (
        ctx.incompleteRestore === undefined &&
        unoffered === undefined &&
        replaced.length === 0 &&
        undeclared === undefined &&
        dropped.value.length === 0
      )
        return ok(left);
      return ok({
        ...left,
        result: {
          ...stored,
          ...(dropped.value.length === 0 ? {} : { [LEFT_ANSWER]: dropped.value }),
          ...(ctx.incompleteRestore === undefined ? {} : { _incomplete: ctx.incompleteRestore }),
          ...(unoffered === undefined ? {} : { _unoffered: unoffered }),
          ...(replaced.length === 0 ? {} : { [REPLACED_ANSWER]: replaced }),
          ...(undeclared === undefined ? {} : { [UNDECLARED_ANSWER]: undeclared }),
        },
      });
    };
  });
}

export function selectTrashStep(content: Instance) {
  return trashed(content, "selectTrash", (type, trash) => async (ctx) => {
    const ids = idsOf(ctx.body, ctx.payload);
    if (ids === null) return ctx.fail("VALIDATION", IDS_REFUSAL);
    const selected = await trash.select(type, ids);
    if (isErr(selected)) return ctx.fail(selected.error);
    return ok({ ...ctx, result: selected.value });
  });
}

export function selectAllTrashStep(content: Instance) {
  return trashed(content, "selectAllTrash", (type, trash) => async (ctx) => {
    const selected = await trash.selectAll(type);
    if (isErr(selected)) return ctx.fail(selected.error);
    return ok({ ...ctx, result: selected.value });
  });
}

export function selectExpiredTrashStep(content: Instance) {
  return trashed(content, "selectExpiredTrash", (type, trash) => async (ctx) => {
    const selected = await trash.selectExpired(type);
    if (isErr(selected)) return ctx.fail(selected.error);
    return ok({ ...ctx, result: selected.value });
  });
}

export function purgeTrashStep(content: Instance) {
  return trashed(content, "purgeTrash", (type, trash) => async (ctx) => {
    const earlier = selectionOf(ctx.result);
    if (earlier === null)
      return ctx.fail(
        "VALIDATION",
        "content.purgeTrash runs after a select step, which names the entries in result.entries",
      );
    const ids = earlier.entries.flatMap((entry) =>
      isRecord(entry) && entry.type === type && typeof entry.id === "string" ? [entry.id] : [],
    );
    const purged = await trash.purge(ids);
    if (isErr(purged)) return ctx.fail(purged.error);
    return ok({ ...ctx, result: { ids, skipped: earlier.skipped } });
  });
}

/** The body of a purge: the ids, and how many documents may be left with a broken reference per entry. */
export const PURGE_INPUT: JsonSchema = {
  type: "object",
  properties: {
    ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: TRASH_MAX_IDS },
    [BREAK_REFERENCES]: REFERENCES_CONSENT_PER_ID,
  },
  required: ["ids"],
  additionalProperties: false,
};

const REF_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    documentId: { type: "string" },
    kind: { type: "string", enum: [...KINDS] },
    locale: { type: ["string", "null"] },
  },
  required: ["id", "type", "documentId", "kind", "locale"],
};
const SKIPPED_SCHEMA: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      reason: { type: "string" },
      total: { type: "integer", minimum: 1, description: "how many documents refer to it, with the reason referenced" },
    },
    required: ["id", "reason"],
  },
};
export const SELECTION_SCHEMA: JsonSchema = {
  type: "object",
  properties: { entries: { type: "array", items: REF_SCHEMA }, skipped: SKIPPED_SCHEMA },
  required: ["entries", "skipped"],
};
export const PURGED_SCHEMA: JsonSchema = {
  type: "object",
  properties: { ids: { type: "array", items: { type: "string" } }, skipped: SKIPPED_SCHEMA },
  required: ["ids", "skipped"],
};
const ACTOR_SCHEMA: JsonSchema = {
  type: "object",
  properties: { id: { type: ["string", "null"] }, name: { type: ["string", "null"] } },
  required: ["id", "name"],
};
export const ITEM_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    type: { type: "string" },
    documentId: { type: "string" },
    kind: {
      type: "string",
      enum: [...KINDS],
      description: "`document` for a deleted document, `translation` for a translation removed from a stored document",
    },
    locale: { type: ["string", "null"] },
    fields: {
      type: "object",
      description:
        "the plain fields (text, slug, enum, number, boolean, date, ref) at the time of deletion; json and richtext are left out",
    },
    deletedAt: { type: "number" },
    expiresAt: {
      type: "number",
      description: "deletedAt plus trashRetentionDays; from then on content.selectExpiredTrash selects the entry",
    },
    deletedBy: ACTOR_SCHEMA,
    translations: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, locale: { type: ["string", "null"] } },
        required: ["id", "locale"],
      },
      description: "the entries of the other locales of a deleted document, which a purge takes along",
    },
  },
  required: [
    "id",
    "type",
    "documentId",
    "kind",
    "locale",
    "fields",
    "deletedAt",
    "expiresAt",
    "deletedBy",
    "translations",
  ],
};

export function anonymizeTrashActorStep(content: Instance) {
  return async (ctx: Context) => {
    const trash = content.trash;
    if (trash === undefined)
      return ctx.fail(
        failure("VALIDATION", "content.anonymizeTrashActor: the module has no trash", {
          hint: "set trashRetentionDays in the content/default config",
        }),
      );
    const id = ctx.params.id ?? (typeof ctx.payload.id === "string" ? ctx.payload.id : undefined);
    if (id === undefined || id === "")
      return ctx.fail("VALIDATION", "content.anonymizeTrashActor: no user id in params.id or the event payload");
    const changed = await trash.anonymizeActor(id);
    if (isErr(changed)) return ctx.fail(changed.error);
    return ok({ ...ctx, result: { entries: changed.value } });
  };
}
