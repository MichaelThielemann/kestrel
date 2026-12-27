import { copyFileSync } from "node:fs";
import { acceptUnreadableReplica, beforeStop, checkTransport } from "./beforeStop.ts";
import { recordQuietly, reportUnchecked, runtimeVersion, type OpsContext } from "./context.ts";
import { messageOf, OpsError } from "./errors.ts";
import { parseJsonOrNull } from "./layout.ts";
import { buildable, cutWarnings, replicaPoint, type PointTarget, type ReplicaPoint } from "./point.ts";
import { confirm } from "./questions.ts";
import { fixedLines, fixedText, literal } from "./redact.ts";
import { rebuildOnce } from "./rebuilt.ts";
import {
  buildPoint,
  markerKey,
  refuseRuntimeBefore6,
  segmentsUntil,
  type Acknowledgement,
  type Generation,
  type Promoted,
} from "./replica.ts";
import {
  SAME_RESTORE_HINT,
  placeAndStart,
  readCurrent,
  reportLoss,
  transportClock,
  whileStopped,
  writeSafetyBackup,
  type RestoreState,
} from "./restore.ts";
import { integrityProblem, type LossReport } from "./sqlite.ts";
import { prepareStop, stopTarget, type BeforeStop, type Stopped } from "./stop.ts";
import { listUpdateRuns, readUpdateRun } from "./update/journal.ts";
import type { VersionSet } from "./update/types.ts";

/** Options of {@link restoreAt}: exactly one of `at` and `generation`. */
export interface RestoreAtOptions {
  /** A time in epoch milliseconds: the newest generation whose snapshot was taken at or before it is restored with its WAL segments up to that time. */
  at?: number;
  /** The name of a replica generation, restored with every WAL segment it holds. */
  generation?: string;
  /** Skip the `pre-restore` backup of the current state. Only an explicit flag sets it, never `--yes`. */
  noSafetyBackup?: boolean;
}

/** The state {@link restoreAt} rebuilt from the replica. */
export interface RestoredPoint {
  generation: string;
  /** The time asked for, in epoch milliseconds; null for a whole generation. */
  requestedAt: number | null;
  /** The time of the last WAL segment applied, or of the snapshot when none was, in epoch milliseconds. */
  lastFrameAt: number;
  /** How many WAL segments were applied on top of the snapshot. */
  segments: number;
}

/** What {@link restoreAt} did. */
export interface RestoreAtResult {
  point: RestoredPoint;
  /**
   * What the restore leaves as it is: outputs in the delivery prefix and originals, as shown before the `confirm`
   * answer. After them, when the state could not be rebuilt again after the stop, the time it ends at and why.
   */
  warnings: string[];
  /** Null when the current replica could not be read, after the `unreadable-current` answer. */
  loss: LossReport | null;
  safetyBackup: string | null;
  sessionsDeleted: number;
  promoted: Promoted | null;
  acknowledgement: Acknowledgement | null;
}

function pointTarget(options: RestoreAtOptions): PointTarget {
  if (options.at !== undefined && options.generation === undefined) return { at: options.at };
  if (options.generation !== undefined && options.at === undefined) return { generation: options.generation };
  throw new OpsError("a restore from the replica takes either a time or a generation", 2, "--at");
}

const flagOf = (target: PointTarget): string => ("at" in target ? "--at" : "--generation");

interface ReleasePlacement {
  generation: string;
  release: VersionSet | null;
  before: VersionSet | null;
  runId: string | null;
  leavesPrevious?: boolean;
  bringsPrevious?: boolean;
}

async function originOf(ctx: OpsContext, generation: Generation): Promise<{ kind: unknown; nonce: unknown } | null> {
  if (generation.files["origin.json"] === undefined) return null;
  const data = await ctx.app.get(markerKey(ctx.env.app.replicaPrefix, generation.name, "origin"));
  const origin: unknown = data === null ? null : parseJsonOrNull(data);
  return typeof origin === "object" && origin !== null
    ? { kind: Reflect.get(origin, "kind"), nonce: Reflect.get(origin, "nonce") }
    : null;
}

async function releasePlacements(ctx: OpsContext, gens: readonly Generation[]): Promise<ReleasePlacement[]> {
  const placements: ReleasePlacement[] = [];
  for (const entry of await listUpdateRuns(ctx, ctx.envName)) {
    const run = await readUpdateRun(ctx, entry.runId);
    for (const record of run.records) {
      const generation = record.data.generation;
      if (record.state !== "done" || typeof generation !== "string") continue;
      if (record.step === "promote" && record.phase === "deploy")
        placements.push({
          generation,
          release: run.versions?.to ?? null,
          before: run.versions?.from ?? null,
          runId: run.runId,
          leavesPrevious: true,
        });
      else if (record.step === "re-promote")
        placements.push({
          generation,
          release: run.versions?.from ?? null,
          before: (run.promoted === null ? run.versions?.from : run.versions?.to) ?? null,
          runId: run.runId,
          leavesPrevious: run.promoted === null,
          bringsPrevious: true,
        });
    }
  }
  const recorded = new Set(placements.map((p) => p.generation));
  const nonces = new Set<unknown>();
  for (const generation of gens) {
    const origin = await originOf(ctx, generation);
    if (origin === null || nonces.has(origin.nonce)) continue;
    nonces.add(origin.nonce);
    if (origin.kind === "upgrade" && !recorded.has(generation.name))
      placements.push({ generation: generation.name, release: null, before: null, runId: null });
  }
  return placements.sort((a, b) => (a.generation < b.generation ? -1 : a.generation > b.generation ? 1 : 0));
}

const releaseOf = (placements: readonly ReleasePlacement[], generation: string): VersionSet | null => {
  const placed = placements.filter((p) => p.generation <= generation).at(-1);
  return placed === undefined ? (placements[0]?.before ?? null) : placed.release;
};

const sameRelease = (a: VersionSet | null, b: VersionSet | null): boolean =>
  a !== null && b !== null && JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

function rolledBackSince(
  placements: readonly ReleasePlacement[],
  generation: string,
  between: readonly ReleasePlacement[],
): boolean {
  const first = between[0];
  const last = between.at(-1);
  if (first?.leavesPrevious !== true || last?.bringsPrevious !== true || first.runId !== last.runId) return false;
  return placements.filter((p) => p.generation <= generation).at(-1)?.runId !== null;
}

const releaseName = (release: VersionSet | null): string =>
  release === null
    ? "an unknown release"
    : `Kestrel ${
        release["@michaelthielemann/kestrel"] ??
        Object.entries(release)
          .map(([name, version]) => `${name}@${version}`)
          .join(", ")
      }`;

async function refuseOtherRelease(ctx: OpsContext, chosen: ReplicaPoint): Promise<void> {
  const newest = chosen.later.at(-1)?.name ?? chosen.generation.name;
  const placements = await releasePlacements(ctx, [...chosen.earlier, chosen.generation, ...chosen.later]);
  const between = placements.filter((p) => p.generation > chosen.generation.name && p.generation <= newest);
  const first = between[0];
  if (first === undefined) return;
  const point = releaseOf(placements, chosen.generation.name);
  const running = releaseOf(placements, newest);
  if (sameRelease(point, running) || rolledBackSince(placements, chosen.generation.name, between)) return;
  const by =
    first.runId === null ? "an update this backup location's journal does not record" : `update run ${first.runId}`;
  throw new OpsError(
    `generation ${chosen.generation.name} holds the data of ${releaseName(point)}, but the environment runs ${releaseName(running)} since ${by} placed generation ${first.generation}, and data of another release does not fit it`,
    1,
    `gen/${first.generation}`,
    {
      hint: fixedText`choose a point after ${literal(first.generation)}, or restore a backup of the release that runs`,
    },
  );
}

function leftAsIs(until: number): string[] {
  const time = literal(new Date(until).toISOString());
  return [
    fixedText`the restore leaves the delivery prefix as it is: the app renders again only the outputs its restored database knows, so outputs of documents created or moved after ${time} stay online until they are removed`,
    fixedText`the restore copies no originals back: an original deleted for good after ${time} stays missing, and the restored media rows that name it point at nothing`,
  ];
}

/**
 * Restores the replica's state at a time, or a whole generation, over the environment: refuses a replication
 * runtime before 6 the target reports, and a point that holds the data of
 * another release than the one that runs, as the update journal's placements tell, where a point from before an update
 * whose rollback placed the state that runs holds the data of that release, known or not; while the app runs, checks that the
 * target can take the state ({@link checkTransport}), rebuilds the point from the replica, checks it, and asks when the
 * newest generation cannot be rebuilt ({@link acceptUnreadableReplica}); shows what the restore leaves as it is and asks
 * `confirm`; stops the app and rebuilds the point again when the app wrote segments that belong to it since. When that
 * fails, the restore takes the state rebuilt before the stop and names where it ends. Then it reports what it discards
 * (with explicit consent for access changes), takes a `pre-restore` backup of the stopped state, empties the login sessions of the rebuilt database, promotes it as the newest replica
 * generation (or places it for a target that keeps its disk) and starts the app. Originals and the delivery prefix
 * stay as they are. A failure after the `pre-restore` backup was written is an {@link OpsError} whose `backupId`
 * names that backup.
 */
export async function restoreAt(ctx: OpsContext, options: RestoreAtOptions): Promise<RestoreAtResult> {
  const target = pointTarget(options);
  const prepared = await beforeStop(ctx, "the restore", () => preparePoint(ctx, target));
  const restartHint = prepared.unreadableAccepted ? SAME_RESTORE_HINT : undefined;
  const stop = await stopTarget(ctx, { before: prepared.before, restartHint });
  return whileStopped(ctx, { ...stop, restartHint }, (state) =>
    restoreStopped(ctx, target, prepared, stop, state, options.noSafetyBackup === true),
  );
}

interface PreparedPoint {
  rebuilt: RebuiltPoint;
  warnings: string[];
  unreadableAccepted: boolean;
  before: BeforeStop;
}

async function preparePoint(ctx: OpsContext, target: PointTarget): Promise<PreparedPoint> {
  refuseRuntimeBefore6(runtimeVersion(await ctx.target.describe()));
  const chosen = await replicaPoint(ctx, target);
  await refuseOtherRelease(ctx, chosen);
  await checkTransport(ctx);
  const rebuilt = await rebuildPoint(ctx, chosen, "point.db");
  const unreadableAccepted = await acceptUnreadableReplica(ctx);
  const warnings = [...cutWarnings(chosen), ...leftAsIs(chosen.at ?? chosen.generation.lastFrameAt)];
  for (const line of warnings) ctx.out.warn(line);
  await ctx.journal.record("restore", "started", { generation: chosen.generation.name, at: chosen.at });
  const upTo =
    chosen.at === null
      ? literal("with every segment it holds")
      : fixedText`up to ${literal(new Date(chosen.at).toISOString())}`;
  await confirm(
    ctx.answers,
    "confirm",
    fixedLines([
      ...warnings,
      fixedText`restore generation ${literal(chosen.generation.name)} ${upTo} over ${literal(ctx.envName)}: the app stops now`,
    ]),
  );
  return { rebuilt, warnings, unreadableAccepted, before: await prepareStop(ctx) };
}

const AGAIN_HINT = fixedText`run the restore again, which shows the new point before it asks`;

interface RebuiltPoint {
  chosen: ReplicaPoint;
  file: string;
  built: Awaited<ReturnType<typeof buildPoint>>;
}

async function buildInto(ctx: OpsContext, chosen: ReplicaPoint, file: string): Promise<RebuiltPoint["built"]> {
  if (segmentsUntil(buildable(chosen), chosen.at).length === chosen.generation.segments.length) {
    const whole = await rebuildOnce(ctx, chosen.generation, { aim: "point" });
    copyFileSync(whole.file, file);
    return whole;
  }
  const built = await buildPoint(
    ctx.app,
    ctx.env.app.replicaPrefix,
    buildable(chosen),
    file,
    chosen.at,
    ctx.replicaSigningKey,
  );
  reportUnchecked(ctx, built);
  return built;
}

async function rebuildPoint(ctx: OpsContext, chosen: ReplicaPoint, name: string): Promise<RebuiltPoint> {
  const file = ctx.workspace.path(name);
  const built = await buildInto(ctx, chosen, file);
  const problem = integrityProblem(file);
  if (problem !== null)
    throw new OpsError(
      `the database rebuilt from generation ${built.generation} ${problem.text}`,
      1,
      "db.sqlite",
      problem.damaged
        ? { hint: fixedText`choose an earlier time, or a backup from before it; either lacks what was saved after it` }
        : { cause: problem.cause },
    );
  return { chosen, file, built };
}

const appliedKeys = (point: ReplicaPoint): string =>
  segmentsUntil(buildable(point), point.at)
    .map((info) => info.key)
    .join("\n");

function changeAtStop(target: PointTarget, confirmed: ReplicaPoint, chosen: ReplicaPoint): OpsError | null {
  if (chosen.generation.name !== confirmed.generation.name)
    return new OpsError(
      `the replica changed while the app stopped: the point is now in generation ${chosen.generation.name}, not ${confirmed.generation.name}, which was confirmed`,
      1,
      flagOf(target),
      { hint: AGAIN_HINT },
    );
  if (chosen.cut.join(",") !== confirmed.cut.join(","))
    return new OpsError(
      `the replica changed while the app stopped: generation ${chosen.generation.name} now lacks segment number(s) ${chosen.cut.join(", ") || "none"} right after the point, not ${confirmed.cut.join(", ") || "none"}`,
      1,
      flagOf(target),
      { hint: AGAIN_HINT },
    );
  return null;
}

function whyComplete({ chosen }: RebuiltPoint): string | null {
  if (chosen.later.length > 0) return fixedText`the app had begun a later generation`;
  return segmentsUntil(chosen.generation, chosen.at).length < chosen.generation.segments.length
    ? fixedText`the replica held a later segment`
    : null;
}

interface PointAfterStop {
  rebuilt: RebuiltPoint;
  lost: string[];
}

async function pointAfterStop(
  ctx: OpsContext,
  target: PointTarget,
  before: RebuiltPoint,
  restartable: boolean,
): Promise<PointAfterStop> {
  const keep = (cause: unknown): PointAfterStop => {
    if (!(cause instanceof OpsError)) throw cause;
    const complete = whyComplete(before);
    if (complete !== null) {
      ctx.out.info(
        fixedText`generation ${literal(before.built.generation)} could not be read again after the stop: ${messageOf(cause)}; the restore takes the state rebuilt from it before, which is complete: ${complete}`,
      );
      return { rebuilt: before, lost: [] };
    }
    const line = fixedText`the chosen state could not be rebuilt again after the stop, so the restore takes the one rebuilt before it, which ends at ${literal(new Date(before.built.at).toISOString())} and lacks what the app saved after that: ${messageOf(cause)}`;
    ctx.out.warn(line);
    return { rebuilt: before, lost: [line] };
  };
  let chosen: ReplicaPoint;
  try {
    chosen = await replicaPoint(ctx, target);
  } catch (cause) {
    return keep(cause);
  }
  const change = changeAtStop(target, before.chosen, chosen);
  if (change !== null && restartable) throw change;
  if (change !== null) return keep(change);
  if (appliedKeys(chosen) === appliedKeys(before.chosen)) return { rebuilt: before, lost: [] };
  try {
    return { rebuilt: await rebuildPoint(ctx, chosen, "point-after-stop.db"), lost: [] };
  } catch (cause) {
    return keep(cause);
  }
}

async function restoreStopped(
  ctx: OpsContext,
  target: PointTarget,
  prepared: PreparedPoint,
  stop: Stopped,
  state: RestoreState,
  noSafetyBackup: boolean,
): Promise<RestoreAtResult> {
  const current = await readCurrent(ctx, stop, prepared.unreadableAccepted);
  const { rebuilt, lost } = await pointAfterStop(ctx, target, prepared.rebuilt, current.kind === "readable");
  const { chosen, file: restoredDb, built } = rebuilt;
  const point: RestoredPoint = {
    generation: built.generation,
    requestedAt: chosen.at,
    lastFrameAt: built.at,
    segments: built.segments,
  };
  const time = new Date(built.at).toISOString();
  ctx.out.info(
    fixedText`generation ${literal(built.generation)} rebuilt up to ${literal(time)} (${built.segments} segment(s))`,
  );
  await ctx.journal.record("point", "done", { ...point });
  const loss = await reportLoss(ctx, current, restoredDb, built.at, time, () => true);
  const clock = await transportClock(ctx);
  const safetyBackup = await writeSafetyBackup(ctx, current, stop.stoppedAt, state, noSafetyBackup);
  const placed = await placeAndStart(ctx, restoredDb, clock, `${built.generation}@${time}`, state);
  await recordQuietly(ctx, "restore", "done", {
    generation: built.generation,
    at: built.at,
    safetyBackup,
    acknowledgement: placed.acknowledgement,
  });
  return { point, warnings: [...prepared.warnings, ...lost], loss, safetyBackup, ...placed };
}
