import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { EXPORT_HINTS } from "./hints.ts";
import type { ExportPlan, JobRow, ReadFailure, Refusal } from "./store.ts";

const DAY_MS = 86_400_000;

/** What the failed run of a chunk reported. */
export function readFailure(event: RunEndEvent): ReadFailure {
  const cause = event.details?.reason;
  return {
    ...(event.step === undefined ? {} : { step: event.step }),
    message: event.message ?? event.code ?? String(event.status),
    ...(typeof cause === "string" ? { cause } : {}),
  };
}

/** The end of a sentence that names the step and the message of a failed read. */
export function placeAndCause(failed: ReadFailure): string {
  return `${failed.step === undefined ? "" : ` at ${failed.step}`}: ${failed.message}`;
}

/** Why an export is given up whose chunk was read as often as `maxAttempts` allows: with the failure a run recorded, when one did. */
export function spentRead(attempts: number, plan: ExportPlan, member: string): Refusal {
  const tried = `reading ${member} was started ${attempts} times without success`;
  const failed = plan.failed ?? null;
  if (failed === null) return { reason: "attempts", message: `${tried}, and no cause was recorded`, member };
  return {
    reason: "read",
    message: `${tried}; the last recorded failure was${placeAndCause(failed)}`,
    member,
    ...(failed.cause === undefined ? {} : { cause: failed.cause }),
  };
}

/** How far an export was when its time was over. */
export function outOfTime(job: JobRow): Refusal {
  const days = Math.round((job.expiresAt - job.createdAt) / DAY_MS);
  const progressAt = job.plan?.progressAt;
  const at = progressAt === undefined ? null : new Date(progressAt).toISOString();
  const total = job.plan?.tasks.length ?? 0;
  const reads = `${Math.min(job.plan?.task ?? 0, total)} of ${total} reads were finished${at === null ? "" : `, the latest progress was at ${at}`}`;
  const state =
    job.phase === "packing"
      ? `everything was read${at === null ? "" : ` at ${at}`}, and the file was not written`
      : reads;
  return {
    reason: "expired",
    message: `the export was not done after ${days} ${days === 1 ? "day" : "days"}: ${state}`,
    ...(progressAt === undefined ? {} : { progressAt }),
  };
}

/** What the log line of a failed export carries beside its message. */
export function failedLine(jobId: string, refusal: Refusal): Record<string, unknown> {
  const hint = Object.entries(EXPORT_HINTS).find(([reason]) => reason === refusal.reason)?.[1];
  return {
    jobId,
    reason: refusal.reason,
    ...(refusal.cause === undefined ? {} : { cause: refusal.cause }),
    ...(hint === undefined ? {} : { hint }),
  };
}
