import { randomUUID } from "node:crypto";
import { createPacer } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { incompleteCause, incompleteHint } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { fieldAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { MARKUP_FIXES, MarkupRefused, unjudgedFailure } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { isKept, keptFailure, partedGaps } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type {
  HistoryEntry,
  TransitionBlock,
  TransitionOption,
  Workflow,
  WorkflowActor,
  WorkflowDefinition,
  WorkflowError,
  WorkflowSchedule,
  WorkflowStatus,
  WorkflowTarget,
} from "@michaelthielemann/kestrel-contracts/workflow";
import type { Err } from "@michaelthielemann/kestrel/result";
import { logWarn, silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import type { ExpandedWorkflow, WorkflowConfig } from "./definitions.ts";
import type { WorkflowReason } from "./reasons.ts";
export { WORKFLOW_REASONS, type WorkflowReason } from "./reasons.ts";

export const HISTORY = "workflow_history";
export const SCHEDULES = "workflow_schedules";
/** The locale recorded when the content model declares no locales at all. */
export const NO_LOCALE = "*";

interface HistoryRow extends Document {
  collection: string;
  documentId: string;
  locale: string;
  transition: string;
  from: string;
  to: string;
  actorId: string | null;
  actorName: string | null;
  scheduledById: string | null;
  scheduledByName: string | null;
  comment: string | null;
  at: number;
}

/** A stored schedule. */
export interface ScheduleRow extends Document {
  collection: string;
  documentId: string;
  locale: string;
  transition: string;
  at: number;
  byId: string | null;
  byName: string | null;
  createdAt: number;
  state: "pending" | "running" | "missed";
  blocked: TransitionBlock | null;
  claimedUntil: number;
  /** Whether a missed schedule was reported; `null` while it is not missed, and on one that was missed while nothing reported them, see {@link WorkflowDefault.reportsMissed}. */
  announced: boolean | null;
}

/** A target normalised to its definition: the locale is the default locale when the state is not kept per locale. */
export interface Located {
  target: WorkflowTarget;
  workflow: ExpandedWorkflow;
}

/** One transition to run. `scheduledBy` is set when a schedule runs it; then the conditions judge the person who planned it. */
export interface TransitionRequest {
  target: WorkflowTarget;
  transition: string;
  actor: WorkflowActor;
  scheduledBy?: WorkflowActor | null;
  comment?: string | null;
  expectedUpdatedAt?: number;
  /** The fields the caller must leave as they are; a refusal for an empty one among them names none. */
  keptFields?: KeptFields | undefined;
}

export interface TransitionDone {
  document: ContentDocument;
  entry: HistoryEntry;
}

/** What running one claimed schedule came to: the transition ran, the schedule was gone, or it was marked missed. */
export type ScheduledRun = { ran: TransitionDone } | { skipped: "gone" } | { missed: TransitionBlock };

/** What one pass over the due schedules found: the schedules this process claimed, and how many it marked missed as late. */
export interface ClaimedDue {
  won: WorkflowSchedule[];
  late: number;
}

/** The stored state of one locale of a document, as the guard needs it. */
export interface StoredState {
  exists: boolean;
  state: string | null;
}

/** `workflow@1` plus the functions the steps of `workflow/default` run. */
export interface WorkflowDefault extends Workflow {
  workflows: Readonly<Record<string, ExpandedWorkflow>>;
  defaultLocale: string;
  locales: readonly string[] | null;
  /** Whether a pipeline runs `workflow.emitMissed`. Only then does a schedule marked missed wait for its report, so a site that wires the step later does not report what it missed before. */
  reportsMissed: boolean;
  locate(target: WorkflowTarget): Located | null;
  storedState(located: Located): Promise<Result<StoredState, WorkflowError>>;
  /** Checks staleness, state and conditions, writes the field through `content@1` and records history. */
  run(request: TransitionRequest): Promise<Result<TransitionDone, WorkflowError>>;
  /**
   * Claims the due pending schedules, and those a run took whose claim expired, oldest first and at most `dueBatch`, for
   * `claimSeconds`. A schedule of a transition
   * into the live state that is more than `latenessSeconds` overdue is marked missed with `late` instead. A schedule
   * another process holds is left alone.
   */
  claimDue(): Promise<Result<ClaimedDue, WorkflowError>>;
  /** Runs one schedule with the person who planned it as `scheduledBy` and deletes it; a schedule that cannot run, or is too late to go live, is marked missed. */
  applyScheduled(scheduleId: string): Promise<Result<ScheduledRun, WorkflowError>>;
  /** Claims and runs every due schedule once. Returns how many ran. */
  runDue(): Promise<Result<number, WorkflowError>>;
  /** Drops history and schedules of a document, or of one locale of it. */
  remove(collection: string, documentId: string, locale?: string): Promise<Result<void, WorkflowError>>;
  /** Replaces the account `fromId` in history and schedules by `to`, or by the anonymous actor. Returns how many rows changed. */
  reassignActor(fromId: string, to: WorkflowActor | null): Promise<Result<number, WorkflowError>>;
}

export interface WorkflowDeps {
  db: Persistence;
  content: Content;
  /** Looks inside the fields of a document that is to go live; without it only the fields themselves are judged. */
  completeness?: Completeness;
  now?: () => number;
  /** Gets a line for a schedule whose transition was refused as invalid; without it none is written. */
  logger?: Logger;
}

const ANONYMOUS: WorkflowActor = { id: null, name: null };

function storageError(error: KestrelError): WorkflowError {
  return failure("TRANSIENT", "workflow/default: could not read or write the workflow state", { cause: error });
}

/** A failure of the store under the schedules as a result of `workflow@1`. */
export function storageFailure(error: KestrelError): Err<WorkflowError> {
  return err(storageError(error));
}

function contentError(error: KestrelError, hint?: string): WorkflowError {
  const code =
    error.code === "NOT_FOUND" || error.code === "CONFLICT" || error.code === "VALIDATION" ? error.code : "TRANSIENT";
  return failure(code, error.message, {
    ...(error.details === undefined ? {} : { details: error.details }),
    ...(hint === undefined || code === "TRANSIENT" ? {} : { hint }),
    cause: error,
  });
}

interface Refusal {
  block: TransitionBlock;
  cause: string;
  hint?: string;
}

type Reader = (locale?: string) => Promise<Result<ContentDocument | null, WorkflowError>>;

function unreadable(refused: MarkupRefused): Refusal {
  const { reason: code, path, locale, message } = refused;
  const details = Object.entries(
    unjudgedFailure("workflow/default", refused, "keeps the document from standing live").details ?? {},
  );
  return {
    block: { code, details: Object.fromEntries(details.filter(([name]) => name !== "reason")) },
    cause: `the HTML at ${path}${locale === undefined ? "" : ` (${locale})`} ${message}`,
    hint: MARKUP_FIXES[code],
  };
}

const blocked = ({ block, cause, hint }: Refusal): WorkflowError =>
  failure("CONFLICT", `workflow/default: transition blocked: ${cause}`, {
    details: { reason: "blocked" satisfies WorkflowReason, ...block },
    ...(hint === undefined ? {} : { hint }),
  });

const isLive = ({ definition }: ExpandedWorkflow, state: string | undefined): boolean =>
  state !== undefined && definition.states[state]?.live === true;

function entryOf(row: HistoryRow): HistoryEntry {
  return {
    id: row.id,
    collection: row.collection,
    documentId: row.documentId,
    locale: row.locale,
    transition: row.transition,
    from: row.from,
    to: row.to,
    actor: { id: row.actorId, name: row.actorName },
    scheduledBy:
      row.scheduledById === null && row.scheduledByName === null
        ? null
        : { id: row.scheduledById, name: row.scheduledByName },
    comment: row.comment,
    at: row.at,
  };
}

function scheduleOf(row: ScheduleRow): WorkflowSchedule {
  return {
    id: row.id,
    collection: row.collection,
    documentId: row.documentId,
    locale: row.locale,
    transition: row.transition,
    at: row.at,
    by: { id: row.byId, name: row.byName },
    createdAt: row.createdAt,
    state: row.state === "missed" ? "missed" : "pending",
    blocked: row.blocked,
  };
}

const targetFilter = (target: WorkflowTarget): Record<string, string> => ({
  collection: target.collection,
  documentId: target.documentId,
  locale: target.locale,
});

export async function createWorkflowDefault(
  config: WorkflowConfig,
  workflows: Readonly<Record<string, ExpandedWorkflow>>,
  deps: WorkflowDeps,
): Promise<WorkflowDefault> {
  const { db, content, completeness, logger = silentLogger } = deps;
  const clock = deps.now ?? (() => Date.now());
  const model = content.model();
  const locales = model.locales !== undefined && model.locales.length > 0 ? model.locales : null;
  const defaultLocale = model.defaultLocale ?? locales?.[0] ?? NO_LOCALE;

  const history = await db.ensureCollection(
    HISTORY,
    {
      collection: "string",
      documentId: "string",
      locale: "string",
      transition: "string",
      from: "string",
      to: "string",
      actorId: "string",
      actorName: "string",
      scheduledById: "string",
      scheduledByName: "string",
      comment: "string",
      at: "number",
    },
    { indexes: [["collection", "documentId", "locale", "at"]] },
  );
  if (isErr(history)) throw new Error(`workflow/default: cannot prepare "${HISTORY}": ${history.error.message}`);
  const schedules = await db.ensureCollection(
    SCHEDULES,
    {
      collection: "string",
      documentId: "string",
      locale: "string",
      transition: "string",
      at: "number",
      byId: "string",
      byName: "string",
      createdAt: "number",
      state: "string",
      blocked: "json",
      claimedUntil: "number",
      announced: "boolean",
    },
    { indexes: [["state", "at"]] },
  );
  if (isErr(schedules)) throw new Error(`workflow/default: cannot prepare "${SCHEDULES}": ${schedules.error.message}`);

  const newest = await db.findMany<HistoryRow>(HISTORY, {}, { sort: { at: "desc" }, limit: 1 });
  let last = isErr(newest) ? 0 : (newest.value.items[0]?.at ?? 0);
  const recordedAt = (): number => {
    last = Math.max(clock(), last + 1);
    return last;
  };

  const definitions: Record<string, WorkflowDefinition> = Object.fromEntries(
    Object.entries(workflows).map(([name, expanded]) => [name, expanded.definition]),
  );

  const locate = (target: WorkflowTarget): Located | null => {
    const workflow = Object.hasOwn(workflows, target.collection) ? workflows[target.collection] : undefined;
    if (workflow === undefined) return null;
    if (
      locales === null
        ? target.locale !== NO_LOCALE && target.locale !== defaultLocale
        : !locales.includes(target.locale)
    )
      return null;
    return { workflow, target: { ...target, locale: workflow.localized ? target.locale : defaultLocale } };
  };

  const noTarget = ({ collection, locale }: WorkflowTarget): WorkflowError =>
    Object.hasOwn(workflows, collection)
      ? failure("NOT_FOUND", `workflow/default: locale "${locale}" is not configured`, {
          details: { reason: "unknown-locale" satisfies WorkflowReason },
        })
      : failure("NOT_FOUND", `workflow/default: "${collection}" has no workflow`, {
          details: { reason: "no-workflow" satisfies WorkflowReason },
        });

  const read = async (
    located: Located,
    locale = located.target.locale,
  ): Promise<Result<ContentDocument | null, WorkflowError>> => {
    const got = await content.get(
      located.target.collection,
      located.target.documentId,
      locales === null ? {} : { locale, fallback: false },
    );
    if (isErr(got)) return err(contentError(got.error));
    return ok(got.value);
  };

  const readerOf = (located: Located): Reader => {
    const known = new Map<string, Result<ContentDocument | null, WorkflowError>>();
    return async (locale = located.target.locale) => {
      const got = known.get(locale) ?? (await read(located, locale));
      known.set(locale, got);
      return got;
    };
  };

  const stateIn = (document: ContentDocument, definition: WorkflowDefinition): string | null => {
    const value = document[definition.field];
    return typeof value === "string" && Object.hasOwn(definition.states, value) ? value : null;
  };

  const latestBy = async (
    target: WorkflowTarget,
    transitions: readonly string[],
  ): Promise<Result<HistoryRow | null, WorkflowError>> => {
    const page = await db.findMany<HistoryRow>(
      HISTORY,
      { ...targetFilter(target), transition: { in: [...transitions] } },
      { sort: { at: "desc" }, limit: 1 },
    );
    if (isErr(page)) return err(storageError(page.error));
    return ok(page.value.items[0] ?? null);
  };

  const incomplete = async (
    located: Located,
    document: ContentDocument,
    readIn: Reader,
    kept: KeptFields | undefined,
  ): Promise<Result<Refusal | null, WorkflowError>> => {
    const { target, workflow } = located;
    const documents = [{ ...(locales === null ? {} : { locale: target.locale }), document }];
    for (const locale of workflow.localized ? [] : (locales ?? [])) {
      if (locale === target.locale || document._translations?.[locale] !== true) continue;
      const translation = await readIn(locale);
      if (isErr(translation)) return translation;
      if (translation.value !== null) documents.push({ locale, document: translation.value });
    }
    const fields = model.types[target.collection]?.fields ?? {};
    const named = `workflow/default: ${target.collection} "${target.documentId}" cannot go live`;
    try {
      const { shown: found, hidden } = partedGaps(
        kept,
        { type: target.collection, fields, ...(completeness === undefined ? {} : { completeness }) },
        documents,
      );
      if (hidden.length > 0) return err(keptFailure("kept-required", named, hidden));
      return ok(
        found === null
          ? null
          : {
              block: { code: "incomplete", details: { ...found } },
              cause: incompleteCause(found),
              hint: incompleteHint(found, [target.locale, defaultLocale]),
            },
      );
    } catch (thrown) {
      if (!(thrown instanceof MarkupRefused)) throw thrown;
      const field = fieldAt(thrown.path);
      return isKept(kept, field)
        ? err(keptFailure("kept-invalid", named, [field], { refusal: `${thrown.message} at ${thrown.path}` }))
        : ok(unreadable(thrown));
    }
  };

  const refusalOf = async (
    located: Located,
    document: ContentDocument,
    readIn: Reader,
    from: string,
    name: string,
    judged: WorkflowActor,
    kept?: KeptFields,
  ): Promise<Result<Refusal | null, WorkflowError>> => {
    const { target, workflow } = located;
    const conditions = workflow.when[name] ?? [];
    for (const condition of conditions) {
      if (condition === "complete") continue;
      if ("defaultLocaleIn" in condition) {
        if (target.locale === defaultLocale) continue;
        const master = await readIn(defaultLocale);
        if (isErr(master)) return master;
        const states = condition.defaultLocaleIn;
        const state = master.value === null ? null : stateIn(master.value, workflow.definition);
        if (state === null || !states.includes(state))
          return ok({
            block: { code: "defaultLocale", details: { locale: defaultLocale, states } },
            cause: `the ${defaultLocale} version is not in ${states.join(" or ")}`,
          });
      } else {
        const transitions = condition.notBy;
        const latest = await latestBy(target, transitions);
        if (isErr(latest)) return latest;
        if (latest.value === null)
          return ok({
            block: { code: "unknownActor", details: { transitions } },
            cause: `who ran ${transitions.join(" or ")} is not recorded`,
          });
        if (judged.id !== null && latest.value.actorId === judged.id)
          return ok({
            block: { code: "sameActor", details: { transitions } },
            cause: `the person who ran ${transitions.join(" or ")} cannot run this one as well`,
          });
      }
    }
    const asksForFields =
      conditions.includes("complete") || isLive(workflow, workflow.definition.transitions[name]?.to);
    return asksForFields && !isLive(workflow, from) ? incomplete(located, document, readIn, kept) : ok(null);
  };

  const run = async (request: TransitionRequest): Promise<Result<TransitionDone, WorkflowError>> => {
    const located = locate(request.target);
    if (located === null) return err(noTarget(request.target));
    const { target, workflow } = located;
    const transition = workflow.definition.transitions[request.transition];
    if (transition === undefined)
      return err(
        failure("VALIDATION", `workflow/default: "${target.collection}" has no transition "${request.transition}"`, {
          hint: `name the transition "${request.transition}" in the workflow of "${target.collection}" again, or plan one it has`,
        }),
      );
    const comment = storableTexts(request.comment ?? null) || null;
    if (transition.comment === "none" && comment !== null)
      return err(
        failure(
          "VALIDATION",
          `workflow/default: "${request.transition}" of "${target.collection}" takes no comment, and one was sent`,
          {
            details: { reason: "comment-not-taken" satisfies WorkflowReason, transition: request.transition },
            hint: `leave the comment out, or set comment to "optional" for "${request.transition}" in the workflow of "${target.collection}"`,
          },
        ),
      );
    if (transition.comment === "required" && (comment === null || comment.trim() === ""))
      return err(
        failure("VALIDATION", `workflow/default: "${request.transition}" needs a comment`, {
          details: { reason: "comment" satisfies WorkflowReason },
        }),
      );
    const readIn = readerOf(located);
    const current = await readIn();
    if (isErr(current)) return current;
    const document = current.value;
    if (document === null)
      return err(failure("NOT_FOUND", `workflow/default: no ${target.collection} "${target.documentId}"`));
    if (request.expectedUpdatedAt !== undefined && document.updatedAt !== request.expectedUpdatedAt) {
      return err(
        failure("CONFLICT", "workflow/default: the document changed since it was read", {
          details: { reason: "stale" satisfies WorkflowReason, updatedAt: document.updatedAt },
        }),
      );
    }
    const from = stateIn(document, workflow.definition);
    if (from === null || !transition.from.includes(from))
      return err(
        failure("CONFLICT", `workflow/default: "${request.transition}" does not start from "${String(from)}"`, {
          details: { reason: "state" satisfies WorkflowReason, state: from },
        }),
      );
    const refusal = await refusalOf(
      located,
      document,
      readIn,
      from,
      request.transition,
      request.scheduledBy ?? request.actor,
      request.keptFields,
    );
    if (isErr(refusal)) return refusal;
    if (refusal.value !== null) return err(blocked(refusal.value));
    const written = await content.update(
      target.collection,
      target.documentId,
      { [workflow.definition.field]: transition.to },
      locales === null ? {} : { locale: target.locale },
    );
    if (isErr(written))
      return err(
        contentError(
          written.error,
          request.scheduledBy === undefined ? undefined : "correct the document and plan the transition again",
        ),
      );
    const scheduledBy = request.scheduledBy ?? null;
    const row = await db.createOne<HistoryRow>(HISTORY, {
      id: randomUUID(),
      ...targetFilter(target),
      transition: request.transition,
      from,
      to: transition.to,
      actorId: request.actor.id,
      actorName: request.actor.name,
      scheduledById: scheduledBy?.id ?? null,
      scheduledByName: scheduledBy?.name ?? null,
      comment,
      at: recordedAt(),
    });
    if (isErr(row)) return err(storageError(row.error));
    return ok({ document: written.value, entry: entryOf(row.value) });
  };

  const schedulesOf = async (target: WorkflowTarget): Promise<Result<ScheduleRow[], WorkflowError>> => {
    const page = await db.findMany<ScheduleRow>(SCHEDULES, targetFilter(target), {
      sort: { at: "asc", createdAt: "asc" },
    });
    if (isErr(page)) return err(storageError(page.error));
    return ok(page.value.items);
  };

  const markMissed = async (
    row: ScheduleRow,
    held: Record<string, unknown>,
    block: TransitionBlock,
  ): Promise<Result<boolean, WorkflowError>> => {
    const marked = await db.updateMany<ScheduleRow>(
      SCHEDULES,
      { id: row.id, ...held },
      { state: "missed", blocked: block, claimedUntil: 0, announced: instance.reportsMissed ? false : null },
    );
    if (isErr(marked)) return storageFailure(marked.error);
    return ok(marked.value === 1);
  };

  const missedBlock = (error: WorkflowError): TransitionBlock | null => {
    if (error.code === "NOT_FOUND") return { code: "gone" };
    if (error.code !== "CONFLICT" && error.code !== "VALIDATION") return null;
    const details = error.details ?? {};
    if (details.reason === "blocked" && typeof details.code === "string")
      return { code: details.code, ...(isRecord(details.details) ? { details: details.details } : {}) };
    return { code: details.reason === "state" ? "state" : "invalid", details: { message: error.message } };
  };

  const lateBlock = (row: ScheduleRow, now: number): TransitionBlock | null => {
    const workflow = Object.hasOwn(workflows, row.collection) ? workflows[row.collection] : undefined;
    const intoLive = workflow !== undefined && isLive(workflow, workflow.definition.transitions[row.transition]?.to);
    return intoLive && now - row.at > config.latenessSeconds * 1000
      ? { code: "late", details: { at: row.at, latenessSeconds: config.latenessSeconds } }
      : null;
  };

  const removeRows = async (filter: Record<string, unknown>): Promise<Result<void, WorkflowError>> => {
    for (const collection of [HISTORY, SCHEDULES]) {
      const gone = await db.deleteMany(collection, filter);
      if (isErr(gone)) return err(storageError(gone.error));
    }
    return ok();
  };

  const instance: WorkflowDefault = {
    workflows,
    defaultLocale,
    locales,
    reportsMissed: false,
    locate,
    run,

    definitions: () => definitions,

    async status(target, actor): Promise<Result<WorkflowStatus | null, WorkflowError>> {
      const located = locate(target);
      if (located === null) return ok(null);
      const readIn = readerOf(located);
      const current = await readIn();
      if (isErr(current)) return current;
      if (current.value === null) return ok(null);
      const state = stateIn(current.value, located.workflow.definition);
      const options: TransitionOption[] = [];
      for (const [name, transition] of Object.entries(located.workflow.definition.transitions)) {
        if (state === null || !transition.from.includes(state)) continue;
        const refusal = await refusalOf(located, current.value, readIn, state, name, actor);
        if (isErr(refusal)) return refusal;
        options.push({ transition: name, to: transition.to, blocked: refusal.value?.block ?? null });
      }
      const planned = await schedulesOf(located.target);
      if (isErr(planned)) return planned;
      return ok({ ...located.target, state, options, schedules: planned.value.map(scheduleOf) });
    },

    async history(target, options = {}): Promise<Result<{ items: HistoryEntry[]; total: number }, WorkflowError>> {
      const located = locate(target);
      if (located === null) return ok({ items: [], total: 0 });
      const page = await db.findMany<HistoryRow>(HISTORY, targetFilter(located.target), {
        sort: { at: "desc" },
        ...(options.limit === undefined ? {} : { limit: options.limit }),
        ...(options.offset === undefined ? {} : { offset: options.offset }),
        withTotal: true,
      });
      if (isErr(page)) return err(storageError(page.error));
      return ok({ items: page.value.items.map(entryOf), total: page.value.total });
    },

    async schedule(target, name, at, by): Promise<Result<WorkflowSchedule, WorkflowError>> {
      const located = locate(target);
      if (located === null) return err(noTarget(target));
      const transition = located.workflow.definition.transitions[name];
      if (transition === undefined || !transition.schedulable)
        return err(failure("VALIDATION", `workflow/default: "${name}" of "${target.collection}" cannot be scheduled`));
      if (!Number.isFinite(at) || at <= clock())
        return err(failure("VALIDATION", "workflow/default: a schedule must lie in the future"));
      const current = await read(located);
      if (isErr(current)) return current;
      if (current.value === null)
        return err(failure("NOT_FOUND", `workflow/default: no ${target.collection} "${target.documentId}"`));
      const planned = await schedulesOf(located.target);
      if (isErr(planned)) return planned;
      const reachable = new Set<string | null>([stateIn(current.value, located.workflow.definition)]);
      for (const row of planned.value)
        if (row.state === "pending" && row.transition !== name && row.at < at)
          reachable.add(located.workflow.definition.transitions[row.transition]?.to ?? null);
      if (!transition.from.some((state) => reachable.has(state))) {
        const states = [...reachable].filter((state) => state !== null);
        return err(
          failure(
            "CONFLICT",
            `workflow/default: "${name}" starts from ${transition.from.join(" or ")}; the document will be in ${states.join(" or ") || "no state"}`,
            { details: { reason: "state" satisfies WorkflowReason } },
          ),
        );
      }
      const replaced = await db.deleteMany(SCHEDULES, { ...targetFilter(located.target), transition: name });
      if (isErr(replaced)) return err(storageError(replaced.error));
      const created = await db.createOne<ScheduleRow>(SCHEDULES, {
        id: randomUUID(),
        ...targetFilter(located.target),
        transition: name,
        at,
        byId: by.id,
        byName: by.name,
        createdAt: clock(),
        state: "pending",
        blocked: null,
        claimedUntil: 0,
        announced: null,
      });
      if (isErr(created)) return err(storageError(created.error));
      return ok(scheduleOf(created.value));
    },

    async unschedule(target, name): Promise<Result<boolean, WorkflowError>> {
      const located = locate(target);
      if (located === null) return ok(false);
      const gone = await db.deleteMany(SCHEDULES, { ...targetFilter(located.target), transition: name });
      if (isErr(gone)) return err(storageError(gone.error));
      return ok(gone.value > 0);
    },

    async storedState(located): Promise<Result<StoredState, WorkflowError>> {
      const current = await read(located);
      if (isErr(current)) return current;
      if (current.value === null) return ok({ exists: false, state: null });
      return ok({ exists: true, state: stateIn(current.value, located.workflow.definition) });
    },

    async claimDue(): Promise<Result<ClaimedDue, WorkflowError>> {
      const now = clock();
      const due = await db.findMany<ScheduleRow>(
        SCHEDULES,
        { state: { in: ["pending", "running"] }, at: { lte: now }, claimedUntil: { lt: now } },
        { sort: { at: "asc", createdAt: "asc" }, limit: config.dueBatch },
      );
      if (isErr(due)) return err(storageError(due.error));
      const won: WorkflowSchedule[] = [];
      let late = 0;
      for (const row of due.value.items) {
        const free = { state: row.state, claimedUntil: { lt: now } };
        const tooLate = lateBlock(row, now);
        if (tooLate !== null) {
          const marked = await markMissed(row, free, tooLate);
          if (isErr(marked)) return marked;
          if (marked.value) late += 1;
          continue;
        }
        const claimed = await db.updateMany<ScheduleRow>(
          SCHEDULES,
          { id: row.id, ...free },
          { state: "pending", claimedUntil: now + config.claimSeconds * 1000 },
        );
        if (isErr(claimed)) return err(storageError(claimed.error));
        if (claimed.value === 1) won.push(scheduleOf(row));
      }
      return ok({ won, late });
    },

    async applyScheduled(scheduleId): Promise<Result<ScheduledRun, WorkflowError>> {
      const found = await db.findMany<ScheduleRow>(SCHEDULES, { id: scheduleId, state: "pending" }, { limit: 1 });
      if (isErr(found)) return err(storageError(found.error));
      const row = found.value.items[0];
      if (row === undefined) return ok({ skipped: "gone" });
      const held = (state: ScheduleRow["state"]) => ({ state, claimedUntil: row.claimedUntil });
      const late = lateBlock(row, clock());
      if (late !== null) {
        const marked = await markMissed(row, held("pending"), late);
        if (isErr(marked)) return marked;
        return ok(marked.value ? { missed: late } : { skipped: "gone" });
      }
      const taken = await db.updateMany<ScheduleRow>(
        SCHEDULES,
        { id: row.id, ...held("pending") },
        { state: "running" },
      );
      if (isErr(taken)) return err(storageError(taken.error));
      if (taken.value !== 1) return ok({ skipped: "gone" });
      const done = await run({
        target: { collection: row.collection, documentId: row.documentId, locale: row.locale },
        transition: row.transition,
        actor: { id: null, name: config.scheduleMarker },
        scheduledBy: { id: row.byId, name: row.byName },
      });
      if (isErr(done)) {
        const block = missedBlock(done.error);
        if (block === null) {
          await db.updateMany<ScheduleRow>(SCHEDULES, { id: row.id, ...held("running") }, { state: "pending" });
          return done;
        }
        const marked = await markMissed(row, held("running"), block);
        if (isErr(marked)) return marked;
        if (!marked.value) return ok({ skipped: "gone" });
        if (block.code === "invalid") {
          const { id, collection, documentId, locale, transition } = row;
          const { message: error, hint } = done.error;
          logWarn(
            logger,
            "workflow/default: a planned transition was refused and did not run; the schedule is marked missed",
            {
              scheduleId: id,
              collection,
              documentId,
              locale,
              transition,
              error,
              ...(hint === undefined ? {} : { hint }),
            },
          );
        }
        return ok({ missed: block });
      }
      const gone = await db.deleteOne(SCHEDULES, row.id);
      if (isErr(gone)) return err(storageError(gone.error));
      return ok({ ran: done.value });
    },

    async runDue(): Promise<Result<number, WorkflowError>> {
      const claimed = await instance.claimDue();
      if (isErr(claimed)) return claimed;
      let ran = 0;
      const pace = createPacer();
      for (const schedule of claimed.value.won) {
        await pace();
        const outcome = await instance.applyScheduled(schedule.id);
        if (isErr(outcome)) return outcome;
        if ("ran" in outcome.value) ran += 1;
      }
      return ok(ran);
    },

    async remove(collection, documentId, locale): Promise<Result<void, WorkflowError>> {
      return removeRows({ collection, documentId, ...(locale === undefined ? {} : { locale }) });
    },

    async reassignActor(fromId, to): Promise<Result<number, WorkflowError>> {
      const target = to ?? ANONYMOUS;
      let changed = 0;
      const updates = [
        () => db.updateMany<HistoryRow>(HISTORY, { actorId: fromId }, { actorId: target.id, actorName: target.name }),
        () =>
          db.updateMany<HistoryRow>(
            HISTORY,
            { scheduledById: fromId },
            { scheduledById: target.id, scheduledByName: target.name },
          ),
        () => db.updateMany<ScheduleRow>(SCHEDULES, { byId: fromId }, { byId: target.id, byName: target.name }),
      ];
      for (const update of updates) {
        const count = await update();
        if (isErr(count)) return err(storageError(count.error));
        changed += count.value;
      }
      return ok(changed);
    },
  };
  return instance;
}
