import { fieldAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import {
  isKept,
  KEPT_REQUIRED_DETAILS,
  withheldNotice,
  type WITHHELD_FIELDS,
} from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import type { HistoryEntry, TransitionBlock, WorkflowStatus } from "@michaelthielemann/kestrel-contracts/workflow";

const REFUSED = "the document was refused, for a reason that can name a field this account may not see";

type Notice = { notice?: typeof WITHHELD_FIELDS };

const pathsOf = (gap: Record<string, unknown>): string[] =>
  Array.isArray(gap.paths) ? gap.paths.filter((path: unknown): path is string => typeof path === "string") : [];

function shownBlock<T extends { blocked: TransitionBlock | null }>(kept: KeptFields, entry: T): T {
  const { blocked } = entry;
  if (blocked === null) return entry;
  const field = blocked.details?.field;
  if (blocked.code === "invalid" || (typeof field === "string" && isKept(kept, field)))
    return { ...entry, blocked: { code: "invalid", details: { message: REFUSED } } };
  if (blocked.code !== "incomplete" || !Array.isArray(blocked.details?.gaps)) return entry;
  const gaps = blocked.details.gaps.filter(isRecord).map((gap) => ({ ...gap, total: pathsOf(gap).length }));
  const paths = blocked.details.gaps.filter(isRecord).flatMap(pathsOf);
  if (paths.some((path) => isKept(kept, fieldAt(path))))
    return { ...entry, blocked: { code: blocked.code, details: KEPT_REQUIRED_DETAILS } };
  return { ...entry, blocked: { code: blocked.code, details: { ...blocked.details, gaps, total: paths.length } } };
}

/**
 * `status` as a run with `kept` may show it: no state, no transition and no plan when the state is in a field it may not
 * see, and for a transition blocked by a field it may not see the words that say so without naming it.
 */
export function shownStatus(
  kept: KeptFields | undefined,
  field: string,
  status: WorkflowStatus,
): WorkflowStatus & Notice {
  if (kept === undefined) return status;
  if (isKept(kept, field)) return { ...status, state: null, options: [], schedules: [], ...withheldNotice(kept) };
  return {
    ...status,
    options: status.options.map((option) => shownBlock(kept, option)),
    schedules: status.schedules.map((schedule) => shownBlock(kept, schedule)),
    ...withheldNotice(kept),
  };
}

/** `page` as a run with `kept` may show it: empty when the states it tells of are in a field the run may not see. */
export function shownHistory(
  kept: KeptFields | undefined,
  field: string,
  page: { items: HistoryEntry[]; total: number },
): { items: HistoryEntry[]; total: number } & Notice {
  return { ...(isKept(kept, field) ? { items: [], total: 0 } : page), ...withheldNotice(kept) };
}
