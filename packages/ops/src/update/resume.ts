import { readManifest } from "../backup.ts";
import { failureOf } from "../context.ts";
import { messageOf, notesOf } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { readUpdateRun, reportOf } from "./journal.ts";
import { abortStartedPrevious, begunRollback, failedAfterStop, passedGuard, resumeAction } from "./resumeAction.ts";
import { guardRollback, guardStillHolds, stoppedBefore } from "./guard.ts";
import { startedPrevious, type StartedPrevious } from "./previousStart.ts";
import { finishStartedRollback } from "./rollback.ts";
import { unlessNamed } from "./startedByHand.ts";
import { stoppedAfterRollback } from "./status.ts";
import { laterDeploys, recordSuperseded } from "./superseded.ts";
import { retireStep, verifyCommand } from "./verify.ts";
import {
  UPDATE_EXIT,
  type RollbackReason,
  type UpdateContext,
  type UpdateExitCode,
  type UpdateOutcome,
  type UpdateRecord,
  type UpdateRun,
  type UpdateRunState,
} from "./types.ts";
import { discardedText, heldText } from "./written.ts";
import { fixedText, literal } from "../redact.ts";

async function outcome(
  ctx: UpdateContext,
  runId: string,
  exitCode: UpdateExitCode,
  message: string,
  fallback: UpdateRunState,
  cause?: unknown,
): Promise<UpdateOutcome> {
  const run = await readUpdateRun(ctx, runId).catch(() => null);
  return {
    exitCode,
    runId,
    state: run?.state ?? fallback,
    message,
    report: run === null ? { runId, steps: [], downtimeMs: null } : reportOf(run),
    ...(cause === undefined ? {} : { notes: notesOf(cause) }),
  };
}

function reasonOf(record: UpdateRecord): RollbackReason {
  const kind = record.data.reason;
  if (kind === "requested") return { kind: "requested" };
  if (kind === "abort") return { kind: "abort" };
  return {
    kind: "automatic",
    failure: typeof record.data.failure === "string" ? record.data.failure : "the deploy failed after the stop",
  };
}

async function rollBackAgain(
  ctx: UpdateContext,
  run: UpdateRun,
  reason: RollbackReason,
  { discarded, held }: { discarded: string; held: string },
): Promise<UpdateOutcome> {
  try {
    const result = await ctx.steps.rollback(ctx, run, reason);
    if (reason.kind === "abort")
      await ctx.journal.record("abort", "done", { phase: "abort", promoted: true, ended: result.ended });
    if (result.ended === "stopped")
      return outcome(
        ctx,
        run.runId,
        UPDATE_EXIT.refused,
        fixedText`${stoppedAfterRollback(ctx, fixedText`the rollback of run ${literal(run.runId)} ran again`, run.versions?.from ?? null)}${discarded}`,
        "rolled-back",
      );
    return outcome(
      ctx,
      run.runId,
      reason.kind === "automatic" ? UPDATE_EXIT.rolledBack : UPDATE_EXIT.done,
      fixedText`rolled back: the previous release runs on generation ${literal(result.generation)}${discarded}`,
      "rolled-back",
    );
  } catch (error) {
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`the rollback did not finish: ${messageOf(error)}${unlessNamed(error, fixedText`; update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} runs it again`)}${held}`,
      "rolling-back",
      error,
    );
  }
}

async function finishStarted(
  ctx: UpdateContext,
  run: UpdateRun,
  started: StartedPrevious,
  reason: RollbackReason,
): Promise<UpdateOutcome | null> {
  const scope = fixedText`--env ${literal(ctx.envName)} --run ${literal(run.runId)}`;
  const begun = begunRollback(run)?.seq ?? Number.POSITIVE_INFINITY;
  const stopped = stoppedBefore(run.records.filter((r) => r.seq < begun));
  try {
    const finished = await finishStartedRollback(ctx, run, started);
    if (finished === null) return null;
    if (reason.kind === "abort")
      await ctx.journal.record("abort", "done", { phase: "abort", promoted: true, ended: finished.ended });
    return outcome(
      ctx,
      run.runId,
      reason.kind === "automatic" ? UPDATE_EXIT.rolledBack : UPDATE_EXIT.done,
      fixedText`rolled back: the previous release runs verified on generation ${literal(finished.generation)}${discardedText(stopped, false)}`,
      "rolled-back",
    );
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`the previous release runs on generation ${literal(started.generation)} since the rollback started it, but it could not be verified: ${messageOf(error)}; update resume ${scope} verifies it again, update rollback ${scope} rolls back again and asks before it discards what the previous release wrote${heldText(stopped)}`,
      "rolling-back",
      error,
    );
  }
}

async function guardedAgain(ctx: UpdateContext, run: UpdateRun, reason: RollbackReason): Promise<UpdateOutcome> {
  const guarded = await guardAgain(ctx, run, reason);
  if (!guarded.ok)
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`not rolled back again: ${guarded.message}; update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} asks again`,
      run.state,
      guarded.cause,
    );
  return rollBackAgain(ctx, run, reason, guarded);
}

async function rollbackPrepared(ctx: UpdateContext, run: UpdateRun): Promise<boolean> {
  try {
    const status = await ctx.target.status();
    return status.state === "stopped" && status.instances === 0 && (await guardStillHolds(ctx, run));
  } catch (caught) {
    const cause = await failureOf(ctx, caught);
    if (cause instanceof Interrupted) throw cause;
    return false;
  }
}

async function guardAgain(
  ctx: UpdateContext,
  run: UpdateRun,
  reason: RollbackReason,
): Promise<{ ok: true; discarded: string; held: string } | { ok: false; message: string; cause?: unknown }> {
  if (run.cutoverBackup === null) return { ok: true, discarded: "", held: "" };
  const manifest = await readManifest(ctx, run.cutoverBackup);
  if (manifest === null)
    return {
      ok: false,
      message: fixedText`the cutover backup ${literal(run.cutoverBackup)} does not exist or is incomplete`,
    };
  return guardRollback(ctx, run, manifest, "ask", reason);
}

/**
 * `update resume`: continues an interrupted run where its journal ended, after a `resume` record. A deploy continues
 * through `continueDeploy`; a rollback that did not finish runs again from its first step (every rollback step can be
 * repeated). It goes through `guardRollback` in mode `ask` first when the app runs, since that rollback ended before its
 * stop, and when the stopped app can hold more than the last backup (`guardStillHolds`), since it was started by hand
 * meanwhile. When the rollback already started the previous release on the generation it promoted, while
 * the app runs that release's droplet, only its verification runs again (`finishStartedRollback`), and a failed
 * verification refuses with the release left running; otherwise the rollback runs again through `guardRollback` in mode
 * `ask`, which compares the stopped replica with that generation. A run that ended after `guardRollback` was done and
 * before its rollback began (`passedGuard`) gets that rollback, for the reason that guard recorded and, while the
 * stopped app still holds what was backed up, without a question. A run whose verification failed before its rollback
 * began is rolled back through `guardRollback` in mode `ask`, since its new release may have served since: the checks
 * of the cutover backup and the replica, the stop, the `rollback-accepted` question when it wrote, and a `pre-restore`
 * backup; so is a deploy whose last step after the stop failed before its automatic rollback began. A halted run is
 * verified again, and when that fails `rollBackAutomatically` decides. The ending is that of the step it continued:
 * exit 0 verified, 3 rolled back, 1 halted or refused. A verified or accepted run whose retire of the previous releases
 * did not end (`retirePending`) retires them again: exit 0 once they are, 1 otherwise. A rollback that began only as a
 * command refused after `accept` is not resumed.
 */
export async function resume(ctx: UpdateContext, run: UpdateRun): Promise<UpdateOutcome> {
  const action = resumeAction(run);
  const scope = fixedText`--env ${literal(ctx.envName)} --run ${literal(run.runId)}`;
  if (action === null)
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`run ${literal(run.runId)} is ${literal(run.state)}; there is nothing to resume${abortStartedPrevious(run) ? fixedText` (update abort began to start the previous release; update abort ${scope} ends the run)` : run.state === "rolling-back" ? fixedText` (no rollback began; update rollback ${scope} starts one)` : literal("")}`,
      run.state,
    );
  await ctx.journal.record("resume", "started", { phase: "resume", state: run.state, lastDone: run.lastDone });
  switch (action) {
    case "rollback": {
      const passed = passedGuard(run);
      const opened = passed ?? begunRollback(run);
      const reason: RollbackReason =
        opened === undefined ? { kind: "automatic", failure: "verification failed" } : reasonOf(opened);
      if (passed !== undefined && reason.kind === "requested")
        await recordSuperseded(ctx, run, await laterDeploys(ctx, run));
      const started = startedPrevious(run);
      const finished = started === null ? null : await finishStarted(ctx, run, started, reason);
      if (finished !== null) return finished;
      if ((started !== null && passed === undefined) || !(await rollbackPrepared(ctx, run)))
        return guardedAgain(ctx, run, reason);
      const stopped = stoppedBefore(run.records);
      return rollBackAgain(ctx, run, reason, { discarded: discardedText(stopped, false), held: heldText(stopped) });
    }
    case "rollback-failed-verify":
    case "rollback-failed-step": {
      const reason: RollbackReason = { kind: "automatic", failure: failedAfterStop(run) ?? "verification failed" };
      const guarded = await guardAgain(ctx, run, reason);
      if (!guarded.ok)
        return outcome(
          ctx,
          run.runId,
          UPDATE_EXIT.refused,
          fixedText`not rolled back: ${guarded.message}; update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} asks again`,
          run.state,
          guarded.cause,
        );
      return rollBackAgain(ctx, run, reason, guarded);
    }
    case "verify":
      if (run.promoted === null)
        return outcome(
          ctx,
          run.runId,
          UPDATE_EXIT.refused,
          fixedText`run ${literal(run.runId)} is halted without a recorded promotion, so it cannot be verified again; update rollback and update abort end it`,
          run.state,
        );
      return verifyCommand(ctx, run);
    case "deploy":
      return ctx.steps.continueDeploy(ctx, run);
    case "retire": {
      const retired = await retireStep(ctx, run, true);
      if (!retired.ok)
        return outcome(
          ctx,
          run.runId,
          UPDATE_EXIT.refused,
          fixedText`retiring the previous releases failed again: ${retired.error}; their droplets can still be started by the platform until update resume, run again once the target answers, has retired them`,
          run.state,
        );
      return outcome(
        ctx,
        run.runId,
        UPDATE_EXIT.done,
        fixedText`the previous releases of run ${literal(run.runId)} are retired`,
        run.state,
      );
    }
  }
}
