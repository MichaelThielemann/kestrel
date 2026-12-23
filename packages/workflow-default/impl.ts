import { randomUUID } from "node:crypto";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { HistoryEntry, TransitionBlock, TransitionOption, Workflow, WorkflowActor, WorkflowDefinition, WorkflowError, WorkflowSchedule, WorkflowStatus, WorkflowTarget } from "@michaelthielemann/kestrel-contracts/workflow";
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

interface ScheduleRow extends Document {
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
  now?: () => number;
}

const ANONYMOUS: WorkflowActor = { id: null, name: null };

function storageError(error: KestrelError): WorkflowError {
  return failure("TRANSIENT", "workflow/default: could not read or write the workflow state", { cause: error });
}

function contentError(error: KestrelError): WorkflowError {
  const code = error.code === "NOT_FOUND" || error.code === "CONFLICT" || error.code === "VALIDATION" ? error.code : "TRANSIENT";
  return failure(code, error.message, { ...(error.details === undefined ? {} : { details: error.details }), cause: error });
}

function blockCause({ code, details }: TransitionBlock): string {
  const listed = (value: unknown): string => (Array.isArray(value) ? value.join(" or ") : String(value));
  if (code === "incomplete") return `required fields of the ${String(details?.locale)} locale are empty`;
  if (code === "defaultLocale") return `the ${String(details?.locale)} version is not in ${listed(details?.states)}`;
  if (code === "unknownActor") return `who ran ${listed(details?.transitions)} is not recorded`;
  if (code === "sameActor") return `the person who ran ${listed(details?.transitions)} cannot run this one as well`;
  return `code ${code}`;
}

const blocked = (block: TransitionBlock): WorkflowError => failure("CONFLICT", `workflow/default: transition blocked: ${blockCause(block)}`, { details: { reason: "blocked" satisfies WorkflowReason, ...block } });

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
    scheduledBy: row.scheduledById === null && row.scheduledByName === null ? null : { id: row.scheduledById, name: row.scheduledByName },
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

const targetFilter = (target: WorkflowTarget): Record<string, string> => ({ collection: target.collection, documentId: target.documentId, locale: target.locale });

export async function createWorkflowDefault(config: WorkflowConfig, workflows: Readonly<Record<string, ExpandedWorkflow>>, deps: WorkflowDeps): Promise<WorkflowDefault> {
  const { db, content } = deps;
  const clock = deps.now ?? (() => Date.now());
  const model = content.model();
  const locales = model.locales !== undefined && model.locales.length > 0 ? model.locales : null;
  const defaultLocale = model.defaultLocale ?? locales?.[0] ?? NO_LOCALE;

  const history = await db.ensureCollection(HISTORY, {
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
  }, { indexes: [["collection", "documentId", "locale", "at"]] });
  if (isErr(history)) throw new Error(`workflow/default: cannot prepare "${HISTORY}": ${history.error.message}`);
  const schedules = await db.ensureCollection(SCHEDULES, {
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
  }, { indexes: [["state", "at"]] });
  if (isErr(schedules)) throw new Error(`workflow/default: cannot prepare "${SCHEDULES}": ${schedules.error.message}`);

  const newest = await db.findMany<HistoryRow>(HISTORY, {}, { sort: { at: "desc" }, limit: 1 });
  let last = isErr(newest) ? 0 : (newest.value.items[0]?.at ?? 0);
  const recordedAt = (): number => {
    last = Math.max(clock(), last + 1);
    return last;
  };

  const definitions: Record<string, WorkflowDefinition> = Object.fromEntries(Object.entries(workflows).map(([name, expanded]) => [name, expanded.definition]));

  const locate = (target: WorkflowTarget): Located | null => {
    const workflow = Object.hasOwn(workflows, target.collection) ? workflows[target.collection] : undefined;
    if (workflow === undefined) return null;
    if (locales === null ? target.locale !== NO_LOCALE && target.locale !== defaultLocale : !locales.includes(target.locale)) return null;
    return { workflow, target: { ...target, locale: workflow.localized ? target.locale : defaultLocale } };
  };

  const noTarget = ({ collection, locale }: WorkflowTarget): WorkflowError =>
    Object.hasOwn(workflows, collection)
      ? failure("NOT_FOUND", `workflow/default: locale "${locale}" is not configured`, { details: { reason: "unknown-locale" satisfies WorkflowReason } })
      : failure("NOT_FOUND", `workflow/default: "${collection}" has no workflow`, { details: { reason: "no-workflow" satisfies WorkflowReason } });

  const read = async (located: Located, locale = located.target.locale): Promise<Result<ContentDocument | null, WorkflowError>> => {
    const got = await content.get(located.target.collection, located.target.documentId, locales === null ? {} : { locale, fallback: false });
    if (isErr(got)) return err(contentError(got.error));
    return ok(got.value);
  };

  const stateIn = (document: ContentDocument, definition: WorkflowDefinition): string | null => {
    const value = document[definition.field];
    return typeof value === "string" && Object.hasOwn(definition.states, value) ? value : null;
  };

  const latestBy = async (target: WorkflowTarget, transitions: readonly string[]): Promise<Result<HistoryRow | null, WorkflowError>> => {
    const page = await db.findMany<HistoryRow>(HISTORY, { ...targetFilter(target), transition: { in: [...transitions] } }, { sort: { at: "desc" }, limit: 1 });
    if (isErr(page)) return err(storageError(page.error));
    return ok(page.value.items[0] ?? null);
  };

  const complete = (document: ContentDocument, collection: string): boolean => {
    const fields = model.types[collection]?.fields ?? {};
    return Object.entries(fields).every(([field, raw]) => typeof raw === "string" || raw.required !== true || (document[field] !== null && document[field] !== undefined));
  };

  const blockOf = async (located: Located, document: ContentDocument, name: string, judged: WorkflowActor): Promise<Result<TransitionBlock | null, WorkflowError>> => {
    const { target, workflow } = located;
    for (const condition of workflow.when[name] ?? []) {
      if (condition === "complete") {
        if (!complete(document, target.collection)) return ok({ code: "incomplete", details: { locale: target.locale } });
      } else if ("defaultLocaleIn" in condition) {
        if (target.locale === defaultLocale) continue;
        const master = await read(located, defaultLocale);
        if (isErr(master)) return master;
        const state = master.value === null ? null : stateIn(master.value, workflow.definition);
        if (state === null || !condition.defaultLocaleIn.includes(state)) return ok({ code: "defaultLocale", details: { locale: defaultLocale, states: condition.defaultLocaleIn } });
      } else {
        const latest = await latestBy(target, condition.notBy);
        if (isErr(latest)) return latest;
        if (latest.value === null) return ok({ code: "unknownActor", details: { transitions: condition.notBy } });
        if (judged.id !== null && latest.value.actorId === judged.id) return ok({ code: "sameActor", details: { transitions: condition.notBy } });
      }
    }
    return ok(null);
  };

  const run = async (request: TransitionRequest): Promise<Result<TransitionDone, WorkflowError>> => {
    const located = locate(request.target);
    if (located === null) return err(noTarget(request.target));
    const { target, workflow } = located;
    const transition = workflow.definition.transitions[request.transition];
    if (transition === undefined) return err(failure("VALIDATION", `workflow/default: "${target.collection}" has no transition "${request.transition}"`));
    const comment = transition.comment === "none" ? null : (request.comment?.trim() || null);
    if (transition.comment === "required" && comment === null) return err(failure("VALIDATION", `workflow/default: "${request.transition}" needs a comment`, { details: { reason: "comment" satisfies WorkflowReason } }));
    const current = await read(located);
    if (isErr(current)) return current;
    const document = current.value;
    if (document === null) return err(failure("NOT_FOUND", `workflow/default: no ${target.collection} "${target.documentId}"`));
    if (request.expectedUpdatedAt !== undefined && document.updatedAt !== request.expectedUpdatedAt) {
      return err(failure("CONFLICT", "workflow/default: the document changed since it was read", { details: { reason: "stale" satisfies WorkflowReason, updatedAt: document.updatedAt } }));
    }
    const from = stateIn(document, workflow.definition);
    if (from === null || !transition.from.includes(from)) return err(failure("CONFLICT", `workflow/default: "${request.transition}" does not start from "${String(from)}"`, { details: { reason: "state" satisfies WorkflowReason, state: from } }));
    const block = await blockOf(located, document, request.transition, request.scheduledBy ?? request.actor);
    if (isErr(block)) return block;
    if (block.value !== null) return err(blocked(block.value));
    const written = await content.update(target.collection, target.documentId, { [workflow.definition.field]: transition.to }, locales === null ? {} : { locale: target.locale });
    if (isErr(written)) return err(contentError(written.error));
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
    const page = await db.findMany<ScheduleRow>(SCHEDULES, targetFilter(target), { sort: { at: "asc", createdAt: "asc" } });
    if (isErr(page)) return err(storageError(page.error));
    return ok(page.value.items);
  };

  const markMissed = async (row: ScheduleRow, block: TransitionBlock): Promise<Result<void, WorkflowError>> => {
    const marked = await db.updateOne<ScheduleRow>(SCHEDULES, row.id, { state: "missed", blocked: block, claimedUntil: 0 });
    if (isErr(marked)) return err(storageError(marked.error));
    return ok();
  };

  const missedBlock = (error: WorkflowError): TransitionBlock | null => {
    if (error.code === "NOT_FOUND") return { code: "gone" };
    if (error.code !== "CONFLICT" && error.code !== "VALIDATION") return null;
    const details = error.details ?? {};
    if (details.reason === "blocked" && typeof details.code === "string") {
      const { reason: _reason, code, ...rest } = details;
      void _reason;
      return { code, details: rest };
    }
    return { code: details.reason === "state" ? "state" : "invalid", details: { message: error.message } };
  };

  const lateBlock = (row: ScheduleRow, now: number): TransitionBlock | null => {
    const workflow = Object.hasOwn(workflows, row.collection) ? workflows[row.collection] : undefined;
    const to = workflow?.definition.transitions[row.transition]?.to;
    const intoLive = to !== undefined && workflow?.definition.states[to]?.live === true;
    return intoLive && now - row.at > config.latenessSeconds * 1000 ? { code: "late", details: { at: row.at, latenessSeconds: config.latenessSeconds } } : null;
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
    locate,
    run,

    definitions: () => definitions,

    async status(target, actor): Promise<Result<WorkflowStatus | null, WorkflowError>> {
      const located = locate(target);
      if (located === null) return ok(null);
      const current = await read(located);
      if (isErr(current)) return current;
      if (current.value === null) return ok(null);
      const state = stateIn(current.value, located.workflow.definition);
      const options: TransitionOption[] = [];
      for (const [name, transition] of Object.entries(located.workflow.definition.transitions)) {
        if (state === null || !transition.from.includes(state)) continue;
        const block = await blockOf(located, current.value, name, actor);
        if (isErr(block)) return block;
        options.push({ transition: name, to: transition.to, blocked: block.value });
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
      if (transition === undefined || !transition.schedulable) return err(failure("VALIDATION", `workflow/default: "${name}" of "${target.collection}" cannot be scheduled`));
      if (!Number.isFinite(at) || at <= clock()) return err(failure("VALIDATION", "workflow/default: a schedule must lie in the future"));
      const current = await read(located);
      if (isErr(current)) return current;
      if (current.value === null) return err(failure("NOT_FOUND", `workflow/default: no ${target.collection} "${target.documentId}"`));
      const planned = await schedulesOf(located.target);
      if (isErr(planned)) return planned;
      const reachable = new Set<string | null>([stateIn(current.value, located.workflow.definition)]);
      for (const row of planned.value) if (row.state === "pending" && row.transition !== name && row.at < at) reachable.add(located.workflow.definition.transitions[row.transition]?.to ?? null);
      if (!transition.from.some((state) => reachable.has(state))) {
        const states = [...reachable].filter((state) => state !== null);
        return err(failure("CONFLICT", `workflow/default: "${name}" starts from ${transition.from.join(" or ")}; the document will be in ${states.join(" or ") || "no state"}`, { details: { reason: "state" satisfies WorkflowReason } }));
      }
      const replaced = await db.deleteMany(SCHEDULES, { ...targetFilter(located.target), transition: name });
      if (isErr(replaced)) return err(storageError(replaced.error));
      const created = await db.createOne<ScheduleRow>(SCHEDULES, { id: randomUUID(), ...targetFilter(located.target), transition: name, at, byId: by.id, byName: by.name, createdAt: clock(), state: "pending", blocked: null, claimedUntil: 0 });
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
      const due = await db.findMany<ScheduleRow>(SCHEDULES, { state: { in: ["pending", "running"] }, at: { lte: now }, claimedUntil: { lt: now } }, { sort: { at: "asc", createdAt: "asc" }, limit: config.dueBatch });
      if (isErr(due)) return err(storageError(due.error));
      const won: WorkflowSchedule[] = [];
      let late = 0;
      for (const row of due.value.items) {
        const tooLate = lateBlock(row, now);
        if (tooLate !== null) {
          const marked = await markMissed(row, tooLate);
          if (isErr(marked)) return marked;
          late += 1;
          continue;
        }
        const claimed = await db.updateMany<ScheduleRow>(SCHEDULES, { id: row.id, state: row.state, claimedUntil: { lt: now } }, { state: "pending", claimedUntil: now + config.claimSeconds * 1000 });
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
      const late = lateBlock(row, clock());
      if (late !== null) {
        const marked = await markMissed(row, late);
        if (isErr(marked)) return marked;
        return ok({ missed: late });
      }
      const taken = await db.updateMany<ScheduleRow>(SCHEDULES, { id: row.id, state: "pending" }, { state: "running" });
      if (isErr(taken)) return err(storageError(taken.error));
      if (taken.value !== 1) return ok({ skipped: "gone" });
      const done = await run({ target: { collection: row.collection, documentId: row.documentId, locale: row.locale }, transition: row.transition, actor: { id: null, name: config.scheduleMarker }, scheduledBy: { id: row.byId, name: row.byName } });
      if (isErr(done)) {
        const block = missedBlock(done.error);
        if (block === null) {
          await db.updateOne<ScheduleRow>(SCHEDULES, row.id, { state: "pending" });
          return done;
        }
        const marked = await markMissed(row, block);
        if (isErr(marked)) return marked;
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
      for (const schedule of claimed.value.won) {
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
        () => db.updateMany<HistoryRow>(HISTORY, { scheduledById: fromId }, { scheduledById: target.id, scheduledByName: target.name }),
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
