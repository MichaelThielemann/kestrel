import { retirePending, ROLLBACK_GUARD_STEP, RUN_STEP } from "./journal.ts";
import { OPEN_STATES, type UpdateRecord, type UpdateRun } from "./types.ts";

/**
 * What `update resume` does with a run: `retire` retires the previous releases again, `rollback` runs a rollback again
 * that began, or the one a finished guard was followed by, `rollback-failed-verify` and `rollback-failed-step` roll back
 * a run whose verification or whose step after the stop failed before its rollback began, `verify` verifies a halted run
 * again, `deploy` continues a deploy.
 */
export type ResumeAction =
  "retire" | "rollback" | "rollback-failed-verify" | "rollback-failed-step" | "verify" | "deploy";

/** The records of `run` after its last `accept` done record, or all of them when it has none. */
export function afterLastAccept(run: Pick<UpdateRun, "records">): UpdateRecord[] {
  const accepted = run.records.map((r) => r.step === "accept" && r.state === "done").lastIndexOf(true);
  return run.records.slice(accepted + 1);
}

/** The newest `rollback` started record of `run` after its last `accept`, or undefined when no rollback began since. */
export function begunRollback(run: Pick<UpdateRun, "records">): UpdateRecord | undefined {
  return afterLastAccept(run)
    .filter((r) => r.step === "rollback" && r.state === "started")
    .at(-1);
}

/**
 * The last {@link ROLLBACK_GUARD_STEP} of `run` after its last `accept` when it ended `done`, recorded the `reason` of
 * the rollback and no rollback began after it: the app is stopped and backed up, and what the rollback discards is
 * accepted. Undefined otherwise.
 */
export function passedGuard(run: Pick<UpdateRun, "records">): UpdateRecord | undefined {
  const last = afterLastAccept(run)
    .filter((r) => r.step === ROLLBACK_GUARD_STEP || (r.step === "rollback" && r.state === "started"))
    .at(-1);
  return last?.step === ROLLBACK_GUARD_STEP && last.state === "done" && typeof last.data.reason === "string"
    ? last
    : undefined;
}

/**
 * Whether `update abort` began to start the previous release of the open run `run` on the unchanged replica and neither
 * the deploy nor a rollback went on since. That release can save from then on, and only `update abort` ends the run
 * without discarding what it saved.
 */
export function abortStartedPrevious(run: Pick<UpdateRun, "state" | "records">): boolean {
  const last = run.records
    .filter(
      (r) =>
        r.state === "started" &&
        r.step !== RUN_STEP &&
        (r.phase === "deploy" || r.phase === "rollback" || (r.phase === "abort" && r.step === "start")),
    )
    .at(-1);
  return OPEN_STATES.has(run.state) && last?.phase === "abort";
}

/**
 * The failure of the last deploy step of `run`, as `<step>: <error>`, when the run is `down` or `verifying` and that
 * step failed after the stop; null otherwise.
 */
export function failedAfterStop(run: Pick<UpdateRun, "state" | "records">): string | null {
  if (run.state !== "down" && run.state !== "verifying") return null;
  const last = run.records
    .filter((r) => r.phase === "deploy" && r.step !== RUN_STEP && r.step !== "run-done" && r.step !== "run-failed")
    .at(-1);
  if (last === undefined || last.state !== "failed" || last.step === "stop") return null;
  return `${last.step}: ${typeof last.data.error === "string" ? last.data.error : "failed"}`;
}

/**
 * The action `update resume` takes on `run`, or null when it refuses with nothing to resume: a `rolling-back` run
 * whose rollback did not begin is resumed only once the guard before it is done ({@link passedGuard}), or when its
 * verification failed and it was never accepted. A run whose previous release `update abort` began to start
 * ({@link abortStartedPrevious}) is not resumed.
 */
export function resumeAction(run: Pick<UpdateRun, "state" | "records">): ResumeAction | null {
  if (retirePending(run)) return "retire";
  if (abortStartedPrevious(run)) return null;
  switch (run.state) {
    case "rolling-back": {
      if (begunRollback(run) !== undefined || passedGuard(run) !== undefined) return "rollback";
      const since = afterLastAccept(run);
      const verifyFailed = since.some(
        (r) =>
          r.step === "verify" &&
          r.state === "done" &&
          (r.phase === "deploy" || r.phase === "verify") &&
          r.data.verdict === "failed",
      );
      return verifyFailed && since.length === run.records.length ? "rollback-failed-verify" : null;
    }
    case "halted":
      return "verify";
    case "down":
    case "verifying":
      return failedAfterStop(run) === null ? "deploy" : "rollback-failed-step";
    case "deploying":
      return "deploy";
    default:
      return null;
  }
}
