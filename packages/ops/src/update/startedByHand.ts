import type { OpsContext } from "../context.ts";
import { readManifest } from "../manifest.ts";
import { placedSince } from "../placements.ts";
import { fixedText, literal } from "../redact.ts";
import { namedByTimeAlone, stableGenerations } from "../replica.ts";
import type { UpdateRun } from "./types.ts";

/** What {@link startedByHand} reads the app and the replica with. */
export type HandContext = Pick<OpsContext, "app" | "backups" | "env" | "envName" | "location" | "poll" | "target">;

/** An app that ran after an update run had stopped it. */
export interface StartedByHand {
  /** The generation it started on: the newest one a tool placed since the cutover, else the one the cutover backup was taken from; null for a run without a cutover backup. */
  startedOn: string | null;
  /** The time up to which {@link StartedByHand.startedOn} holds the state, in epoch milliseconds. */
  since: number;
  /** Whether the replica holds what the run placed since the cutover ({@link placedSince}), so that `update abort` rolls back and does not keep what the app saved. */
  placed: boolean;
  /** Whether the replica shows a generation of its own. */
  wrote: boolean;
  /** Whether {@link StartedByHand.startedOn} is a placement the run did not finish and nothing follows it: no release starts on it, so the app saved nothing. */
  refused: boolean;
}

/**
 * Whether the app runs, or wrote a generation of its own into the replica, although run `run` left it stopped and
 * started no release since; null when neither shows. Of a run without a cutover backup only an app that runs counts:
 * that backup is still to be taken and will hold what a stopped one wrote. An app that is stopped again without its
 * teardown and with no sync does not show.
 */
export async function startedByHand(ctx: HandContext, run: UpdateRun): Promise<StartedByHand | null> {
  const status = await ctx.target.status();
  const runs = status.state !== "stopped" || status.instances > 0;
  const manifest = run.cutoverBackup === null ? null : await readManifest(ctx, run.cutoverBackup);
  const source = manifest?.source.generation ?? null;
  if (manifest === null || source === null) return runs ? { startedOn: null, since: run.lastAt, placed: false, wrote: false, refused: false } : null;
  const generations = await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll);
  const base = generations.filter((g) => g.name > source && namedByTimeAlone(g.name)).at(-1);
  const startedOn = base?.name ?? source;
  const wrote = generations.some((g) => g.name > startedOn);
  if (!runs && !wrote) return null;
  const placed = await placedSince(ctx, run, source, generations);
  return { startedOn, since: base?.at ?? manifest.source.lastFrameAt ?? manifest.createdAt, placed: placed !== null, wrote, refused: placed === "cut-off" };
}

/** What {@link endedOnlyBy} found: the `command` that ends the run, and why the run does not go on and what that command does with what the app saved. */
export interface EndedOnlyBy {
  command: "abort" | "rollback";
  text: string;
}

function byHandText(run: Pick<UpdateRun, "env" | "runId">, { placed, refused }: StartedByHand): string {
  const next = fixedText`update ${literal(placed ? "rollback" : "abort")} --env ${literal(run.env)} --run ${literal(run.runId)}`;
  if (refused) return fixedText`the app was started by hand after the run had stopped it, on a placement the run did not finish; no release starts on that one, so it saved nothing; ${next} brings the cutover state back`;
  return fixedText`the app was started by hand after the run had stopped it, and going on would discard what it saved; ${next} ${placed ? literal("asks before it discards that and takes a safety backup") : literal("ends the run and keeps it")}`;
}

/**
 * The command that ends run `run` when neither its deploy nor an automatic rollback can go on without discarding what
 * an app saved that was started by hand ({@link startedByHand}): `abort` keeps it, and once the run promoted its
 * release, `rollback` asks before it discards it. Null when nothing keeps them, also once the deploy started its release,
 * and for an app that wrote nothing yet once the deploy swapped that release in, which the app then runs.
 */
export async function endedOnlyBy(ctx: HandContext, run: UpdateRun): Promise<EndedOnlyBy | null> {
  if (run.records.some((r) => r.phase === "deploy" && r.step === "start")) return null;
  const hand = await startedByHand(ctx, run);
  if (hand === null || (!hand.wrote && run.records.some((r) => r.phase === "deploy" && r.step === "swap" && r.state === "done"))) return null;
  return { command: hand.placed ? "rollback" : "abort", text: byHandText(run, hand) };
}
