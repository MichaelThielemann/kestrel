import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type {
  HistoryEntry,
  TransitionBlock,
  WorkflowSchedule,
  WorkflowTarget,
} from "@michaelthielemann/kestrel-contracts/workflow";

export const HISTORY = "workflow_history";
export const SCHEDULES = "workflow_schedules";
export interface HistoryRow extends Document {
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
  /** Whether a missed schedule was reported; `null` while it is not missed, and on one that was missed while nothing reported them, see `WorkflowDefault.reportsMissed`. */
  announced: boolean | null;
}

export function entryOf(row: HistoryRow): HistoryEntry {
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

export function scheduleOf(row: ScheduleRow): WorkflowSchedule {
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

export const targetFilter = (target: WorkflowTarget): Record<string, string> => ({
  collection: target.collection,
  documentId: target.documentId,
  locale: target.locale,
});

/** Declares the two tables of the module, with the indexes its queries use. */
export async function ensureTables(db: Persistence): Promise<void> {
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
}

/** The time of the newest history entry, 0 without one. Throws where it cannot be read. */
export async function newestHistoryTime(db: Persistence): Promise<number> {
  const newest = await db.findMany<HistoryRow>(HISTORY, {}, { sort: { at: "desc" }, limit: 1 });
  if (isErr(newest))
    throw new Error(
      `workflow/default: cannot read the newest entry of "${HISTORY}": ${newest.error.message}; ${newest.error.hint ?? "start again once the store answers"}`,
      { cause: newest.error },
    );
  return newest.value.items[0]?.at ?? 0;
}
