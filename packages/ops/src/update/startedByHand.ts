import type { OpsContext } from "../context.ts";
import { OpsError } from "../errors.ts";
import { readManifest } from "../manifest.ts";
import { newestPlaced, placedSince } from "../placements.ts";
import { fixedText, literal } from "../redact.ts";
import { namedByTimeAlone, stableGenerations } from "../replica.ts";
import { ROLLBACK_GUARD_STEP } from "./journal.ts";
import { notCheckedFromHere } from "./probe.ts";
import { isUpdateTarget } from "./target.ts";
import type { UpdateRun } from "./types.ts";

/** What {@link startedByHand} reads the app and the replica with. */
export type HandContext = Pick<OpsContext, "app" | "backups" | "env" | "envName" | "location" | "poll" | "target">;

/**
 * What stands on a replica whose newest generation is a placement the run did not finish, on which no release starts:
 * an instance of the app that `runs`, so it started before that placement showed and can hold changes the replica
 * lacks; the generation the app `saved`, which sorts before that placement; or `nothing` of either.
 */
export type CutOff = { state: "runs" } | { state: "saved"; generation: string } | { state: "nothing" };

/** An app that ran after an update run had stopped it. */
export interface StartedByHand {
  /** The generation it started on: the newest one a tool placed whole since the cutover, else the one the cutover backup was taken from; null for a run without a cutover backup. */
  startedOn: string | null;
  /** The time up to which {@link StartedByHand.startedOn} holds the state, in epoch milliseconds. */
  since: number;
  /** Whether the replica holds what the run placed since the cutover ({@link placedSince}) and nothing the app saved below a {@link StartedByHand.cutOff} one, so that `update abort` rolls back and does not keep what the app saved. */
  placed: boolean;
  /** Whether the replica shows a generation of its own. */
  wrote: boolean;
  /** Set while the run's newest placement is not finished and nothing sorts after it. */
  cutOff: CutOff | null;
}

async function instanceRuns(ctx: HandContext): Promise<boolean> {
  if (!isUpdateTarget(ctx.target)) return true;
  const probe = await ctx.target.probeReady();
  return probe.outcome !== "unverifiable" || notCheckedFromHere(probe);
}

const guardedGenerations = (run: Pick<UpdateRun, "records">): string[] =>
  run.records
    .filter((r) => r.step === ROLLBACK_GUARD_STEP && r.state === "done")
    .map(({ data: { generation } }) => (typeof generation === "string" ? generation : ""));

/** The newest generation of the replica when the last finished `guardRollback` of run `run` had stopped the app, asked about it and backed it up, or an empty text when it recorded none. */
export const guardedUpTo = (run: Pick<UpdateRun, "records">): string => guardedGenerations(run).at(-1) ?? "";

/** Like {@link guardedUpTo}, of the last such guard that found a generation of the app newest and not a placement, which can sort after what the app saved. */
export const guardedOwnUpTo = (run: Pick<UpdateRun, "records">): string =>
  guardedGenerations(run)
    .filter((name) => name !== "" && !namedByTimeAlone(name))
    .at(-1) ?? "";

/**
 * Whether the app runs, or wrote a generation of its own into the replica, although run `run` left it stopped and
 * started no release since; null when neither shows. Of a run without a cutover backup only an app that runs counts:
 * that backup is still to be taken and will hold what a stopped one wrote. An app that is stopped again without its
 * teardown and with no sync does not show, nor does what the app wrote before a rollback of the run asked about it.
 */
export async function startedByHand(ctx: HandContext, run: UpdateRun): Promise<StartedByHand | null> {
  const status = await ctx.target.status();
  const runs = status.state !== "stopped" || status.instances > 0;
  const manifest = run.cutoverBackup === null ? null : await readManifest(ctx, run.cutoverBackup);
  const source = manifest?.source.generation ?? null;
  if (manifest === null || source === null)
    return runs ? { startedOn: null, since: run.lastAt, placed: false, wrote: false, cutOff: null } : null;
  const generations = await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll);
  const base = await newestPlaced(
    ctx,
    generations.filter((g) => g.name > source),
  );
  const startedOn = base?.name ?? source;
  const placed = await placedSince(ctx, run, source, generations);
  const own = generations
    .filter((g) => g.name > startedOn && !namedByTimeAlone(g.name) && g.name > guardedUpTo(run))
    .at(-1);
  if (!runs && own === undefined) return null;
  const found = {
    startedOn,
    since: base?.at ?? manifest.source.lastFrameAt ?? manifest.createdAt,
    wrote: own !== undefined,
  };
  if (placed !== "cut-off") return { ...found, placed: placed !== null, cutOff: null };
  const cutOff: CutOff =
    runs && (await instanceRuns(ctx))
      ? { state: "runs" }
      : own !== undefined
        ? { state: "saved", generation: own.name }
        : { state: "nothing" };
  return { ...found, placed: cutOff.state === "nothing", cutOff };
}

/** What {@link endedOnlyBy} found: the `command` that ends the run, and why the run does not go on and what that command does with what the app saved. */
export interface EndedOnlyBy {
  command: "abort" | "rollback";
  text: string;
}

/** Ends a rollback that finds, after its own stop, what {@link endedOnlyBy} names; its message names the command that goes on, which is not `update resume`. */
export class EndedOnlyByError extends OpsError {}

/** `next`, the end of a message that names a command to go on with, or nothing when `error` names another one itself ({@link EndedOnlyByError}). */
export const unlessNamed = (error: unknown, next: string): string => (error instanceof EndedOnlyByError ? "" : next);

/**
 * Warns when the replica shows a generation an app saved after generation `floor` that sorts before the placement
 * `placed`, as one of an app whose clock is behind does that ran while that placement uploaded. `wayBack` gives the
 * hint for the newest such generation.
 */
export async function warnSavedBelow(
  ctx: Pick<OpsContext, "app" | "env" | "out" | "poll">,
  floor: string,
  placed: string,
  wayBack: (saved: string) => string,
): Promise<void> {
  const saved = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll))
    .filter((g) => g.name > floor && g.name < placed && !namedByTimeAlone(g.name))
    .at(-1);
  if (saved === undefined) return;
  ctx.out.warn(
    fixedText`an app that ran after the stop saved generation ${literal(saved.name)}, which sorts before the promoted generation ${literal(placed)}, so no release starts on it and the app lacks what was saved there`,
    { hint: wayBack(saved.name) },
  );
}

/** Why nothing but the command it names ends run `run` over an app that was started by hand, and what is to be done before that. */
export function byHandText(
  run: Pick<UpdateRun, "env" | "runId">,
  { placed, cutOff }: Pick<StartedByHand, "placed" | "cutOff">,
): string {
  const next = fixedText`update ${literal(placed ? "rollback" : "abort")} --env ${literal(run.env)} --run ${literal(run.runId)}`;
  switch (cutOff?.state) {
    case "runs":
      return fixedText`the app was started by hand after the run had stopped it, and it runs on the state before a placement the run did not finish, so the replica may lack what it saved; stop the app by hand, which ships that, then ${next} ends the run and keeps it`;
    case "saved":
      return fixedText`the app that was started by hand after the run had stopped it saved generation ${literal(cutOff.generation)}, and no release starts on it, since a placement the run did not finish sorts after it; run kestrel restore --generation ${literal(cutOff.generation)} --env ${literal(run.env)}, then ${next} ends the run and keeps it`;
    case "nothing":
      return fixedText`the app was started by hand after the run had stopped it, on a placement the run did not finish; no release starts on that one, and no instance of the app runs; ${next} brings the cutover state back`;
    case undefined:
      return fixedText`the app was started by hand after the run had stopped it, and going on would discard what it saved; ${next} ${placed ? literal("asks before it discards that and takes a safety backup") : literal("ends the run and keeps it")}`;
  }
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
  if (
    hand === null ||
    (!hand.wrote && run.records.some((r) => r.phase === "deploy" && r.step === "swap" && r.state === "done"))
  )
    return null;
  return { command: hand.placed ? "rollback" : "abort", text: byHandText(run, hand) };
}
