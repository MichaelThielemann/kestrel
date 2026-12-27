import { readManifest } from "../backup.ts";
import { messageOf, notesOf } from "../errors.ts";
import { failureOf, READY_HINT, recordQuietly, startTarget } from "../context.ts";
import { Interrupted } from "../interrupt.ts";
import { placedSince, refuseUnfinishedPlacement } from "../placements.ts";
import { confirm } from "../questions.ts";
import { stableGenerations } from "../replica.ts";
import { releaseUnfinishedBackups, releaseUpdatePin } from "./cleanup.ts";
import { guardRollback } from "./guard.ts";
import { unlessNamed } from "./startedByHand.ts";
import { stoppedAfterRollback } from "./status.ts";
import { readUpdateRun, reportOf } from "./journal.ts";
import { notCheckedFromHere } from "./probe.ts";
import { resumeAction } from "./resumeAction.ts";
import {
  OPEN_STATES,
  UPDATE_EXIT,
  type UpdateContext,
  type UpdateExitCode,
  type UpdateOutcome,
  type UpdateRun,
  type UpdateRunState,
} from "./types.ts";
import { fixedText, literal } from "../redact.ts";
import { describeProbe } from "./verify.ts";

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

async function placedAfterCutover(ctx: UpdateContext, run: UpdateRun): Promise<boolean> {
  if (run.cutoverBackup === null) return false;
  const manifest = await readManifest(ctx, run.cutoverBackup);
  const source = manifest?.source.generation ?? null;
  if (source === null || run.records.some((r) => r.step === "re-promote" && r.state === "done")) return true;
  return (
    (await placedSince(ctx, run, source, await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll))) !==
    null
  );
}

async function releasePins(ctx: UpdateContext, run: UpdateRun): Promise<void> {
  await releaseUnfinishedBackups(ctx, run);
  if (run.cutoverBackup !== null && (await releaseUpdatePin(ctx, run.cutoverBackup, run.runId)))
    await recordQuietly(ctx, "unpin", "done", { backupId: run.cutoverBackup });
}

async function acceptedUnready(ctx: UpdateContext): Promise<string | null> {
  const accepted = ctx.answers.answers["unready-previous"] !== undefined;
  if (
    !(accepted && notCheckedFromHere(await ctx.target.probeReady())) &&
    (await ctx.target.waitReady(ctx.readyTimeoutMs))
  )
    return null;
  const probe = await ctx.target.probeReady();
  if (probe.outcome === "ready") return null;
  const unready = fixedText`the previous release was started, but its readiness check did not pass: ${describeProbe(probe)}`;
  await confirm(ctx.answers, "unready-previous", unready, READY_HINT);
  return unready;
}

/**
 * `update abort`: ends an open run without finishing it. Before the promotion it starts the previous release again on
 * the unchanged replica, releases the run's update pins, also on a cutover backup that was not finished, and records
 * `abort` with `promoted: false`. A signal that arrives once that release started does not keep the run open, except
 * when it also ends the program of the platform that waits for the readiness check. When the app runs already although
 * the run began to stop it, the abort waits for its readiness check, and one that does not pass keeps the run open until
 * the question `unready-previous` is accepted. After the promotion it rolls back first (`RollbackReason` `abort`), so the
 * old droplet never starts on a converted generation; once the new release started, that rollback goes through
 * `guardRollback` like `update rollback`: the checks of the cutover backup and the replica, the stop, the question when
 * the new release wrote since its start, and a verified `pre-restore` backup; over a replica that cannot be read every
 * question comes before the stop. A generation the run placed after the cutover backup's source, whole or cut off, counts
 * as promoted even when the journal did not record the promotion; one the previous release wrote does not, nor one a
 * restore by hand placed: the abort keeps that state, and refuses while that restore is unfinished.
 */
export async function abort(ctx: UpdateContext, run: UpdateRun): Promise<UpdateOutcome> {
  if (!OPEN_STATES.has(run.state))
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`run ${literal(run.runId)} is ${literal(run.state)}, not open; there is nothing to abort`,
      run.state,
    );
  const promoted = run.promoted !== null || (await placedAfterCutover(ctx, run));
  let discarded = "";
  let held = "";
  if (promoted && run.cutoverBackup !== null) {
    const manifest = await readManifest(ctx, run.cutoverBackup);
    if (manifest === null)
      return outcome(
        ctx,
        run.runId,
        UPDATE_EXIT.refused,
        fixedText`the cutover backup ${literal(run.cutoverBackup)} of run ${literal(run.runId)} does not exist or is incomplete, so there is no state to go back to`,
        run.state,
      );
    const guarded = await guardRollback(ctx, run, manifest, "ask", { kind: "abort" });
    if (!guarded.ok)
      return outcome(
        ctx,
        run.runId,
        UPDATE_EXIT.refused,
        fixedText`not aborted: ${guarded.message}`,
        run.state,
        guarded.cause,
      );
    ({ discarded, held } = guarded);
  }
  await ctx.journal.record("abort", "started", { phase: "abort", state: run.state });
  if (promoted) {
    try {
      const result = await ctx.steps.rollback(ctx, run, { kind: "abort" });
      await ctx.journal.record("abort", "done", { phase: "abort", promoted: true, ended: result.ended });
      if (result.ended === "stopped")
        return outcome(
          ctx,
          run.runId,
          UPDATE_EXIT.refused,
          fixedText`${stoppedAfterRollback(ctx, fixedText`run ${literal(run.runId)} was aborted`, run.versions?.from ?? null)}${discarded}`,
          "rolled-back",
        );
      return outcome(
        ctx,
        run.runId,
        UPDATE_EXIT.done,
        fixedText`aborted: the cutover state is promoted again and the previous release runs on generation ${literal(result.generation)}${discarded}`,
        "rolled-back",
      );
    } catch (error) {
      await recordQuietly(ctx, "abort", "failed", { phase: "abort", promoted: true, message: messageOf(error) });
      return outcome(
        ctx,
        run.runId,
        UPDATE_EXIT.refused,
        fixedText`the abort did not finish its rollback: ${messageOf(error)}${unlessNamed(error, fixedText`; update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} runs it again`)}${held}`,
        "rolling-back",
        error,
      );
    }
  }
  const scope = fixedText`--env ${literal(ctx.envName)} --run ${literal(run.runId)}`;
  let resumes = resumeAction(run) !== null && run.state !== "deploying";
  let started = false;
  let unready: string | null = null;
  try {
    started = (await ctx.target.status()).state === "started";
    if (run.records.some((r) => r.step === "stop")) {
      await refuseUnfinishedPlacement(ctx, await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll));
      if (started) unready = await acceptedUnready(ctx);
    }
    if (!started) {
      const current = await ctx.target.currentDroplet();
      if (run.previousDroplet !== null && current !== run.previousDroplet) {
        await ctx.target.setDroplet(run.previousDroplet);
        await ctx.journal.record("restore-droplet", "done", { droplet: run.previousDroplet });
      }
      resumes = false;
      await ctx.journal.record("start", "started", { reason: "abort before the promotion" });
      await startTarget(ctx);
    }
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    await recordQuietly(ctx, "abort", "failed", { phase: "abort", promoted: false, message: messageOf(error) });
    const message = started
      ? fixedText`the run stays open: ${messageOf(error)}; update abort ${scope} checks the release again`
      : fixedText`the abort could not start the previous release, so the app may be down: ${messageOf(error)}; update abort ${scope} tries it again${resumes ? fixedText`, and update resume ${scope} goes on with the run` : literal("")}`;
    return outcome(ctx, run.runId, UPDATE_EXIT.refused, message, run.state, error);
  }
  let pinned = true;
  try {
    await releasePins(ctx, run).catch((error: unknown) => {
      if (!(error instanceof Interrupted)) throw error;
      return releasePins(ctx, run);
    });
    pinned = false;
    await ctx.journal.record("abort", "done", { phase: "abort", promoted: false });
  } catch (error) {
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`${unready ?? literal("the previous release runs")}, but ${pinned ? literal("the update pin of the run is still held") : literal("the journal does not show that the run ended")}: ${messageOf(error)}; update abort ${scope} ends the run`,
      run.state,
      error,
    );
  }
  return outcome(
    ctx,
    run.runId,
    UPDATE_EXIT.done,
    fixedText`aborted before the promotion: ${unready ?? literal("the previous release runs on the unchanged replica")}`,
    "aborted",
  );
}
