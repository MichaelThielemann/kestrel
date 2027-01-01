import { snapshotTime } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import type { OpsContext } from "./context.ts";
import { OpsError } from "./errors.ts";
import { fixedText, literal } from "./redact.ts";
import { unfinishedPlacements } from "./placements.ts";
import {
  completeGeneration,
  completeUntil,
  noGeneration,
  segmentsBelow,
  stableGenerations,
  type Generation,
} from "./replica.ts";

/** Where a restore from the replica goes: the state at the time `at`, in epoch milliseconds, or the whole generation named `generation`. */
export type PointTarget = { at: number } | { generation: string };

/** The generation chosen for a {@link PointTarget}. */
export interface ReplicaPoint {
  /** The generation, listed again until its segment numbers run without a gap, for `at` up to the first segment stamped after it. */
  generation: Generation;
  /** The time its segments apply up to, or null for all of them. */
  at: number | null;
  /** The generations before it, oldest first, unfinished placements left out. */
  earlier: Generation[];
  /** The generations after it, oldest first, unfinished placements left out. */
  later: Generation[];
  /** Segment numbers missing right before the first segment stamped after `at`, so the state ends before them. */
  cut: number[];
}

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Chooses the generation of the replica to restore for `target`: for `at`, the newest generation whose snapshot was
 * taken at or before it (the time its name carries, which can lie before the name's own time); for `generation`,
 * the one of that name. An unfinished placement of an earlier restore is never chosen. Exit 1 when no generation
 * fits. For `at`, a gap among the segments stamped up to it is refused, while segments missing right before the first
 * one stamped after it are named in `cut`.
 */
export async function replicaPoint(ctx: OpsContext, target: PointTarget): Promise<ReplicaPoint> {
  const prefix = ctx.env.app.replicaPrefix;
  const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
  const unfinished = new Set(await unfinishedPlacements(ctx, gens));
  const eligible = gens.filter((g) => !unfinished.has(g.name));
  const range =
    eligible.length === 0
      ? "holds no generation"
      : `holds ${eligible.length} generation(s), from ${eligible[0]?.name ?? ""} (snapshot ${iso(snapshotTime(eligible[0]?.name ?? ""))}) to ${eligible.at(-1)?.name ?? ""}`;
  let index: number;
  if ("generation" in target) {
    if (unfinished.has(target.generation))
      throw new OpsError(
        `generation ${target.generation} is an unfinished placement of an earlier restore (a snapshot without origin.json), not a state the app ran with`,
        1,
        "--generation",
        { hint: fixedText`choose another generation of the replica` },
      );
    index = eligible.findIndex((g) => g.name === target.generation);
    if (index < 0)
      throw new OpsError(
        `generation ${target.generation} is not under ${prefix}gen/ or has no snapshot; the replica ${range}`,
        1,
        "--generation",
        { hint: fixedText`choose a generation of that range` },
      );
  } else {
    index = eligible.map((g) => snapshotTime(g.name) <= target.at).lastIndexOf(true);
    if (index < 0)
      throw new OpsError(
        `no generation under ${prefix}gen/ holds a snapshot taken at or before ${iso(target.at)}; the replica ${range} and reaches back as far as replication-sqlite's retentionSeconds keeps generations`,
        1,
        "--at",
        { hint: fixedText`choose a later time, or a backup from before it` },
      );
  }
  const chosen = eligible[index];
  if (chosen === undefined) throw await noGeneration(ctx.app, prefix);
  const listed =
    "at" in target
      ? await completeUntil(ctx.app, prefix, chosen, target.at, ctx.poll)
      : { generation: await completeGeneration(ctx.app, prefix, chosen, ctx.poll, "point"), cut: [] };
  return {
    generation: listed.generation,
    at: "at" in target ? target.at : null,
    earlier: eligible.slice(0, index),
    later: eligible.slice(index + 1),
    cut: listed.cut,
  };
}

/** The warning that the state of `point` ends before segments missing right before the first one stamped after its time; none when nothing is missing there. */
export function cutWarnings(point: ReplicaPoint): string[] {
  if (point.cut.length === 0 || point.at === null) return [];
  return [
    fixedText`generation ${literal(point.generation.name)} lacks segment number(s) ${literal(point.cut.join(", "))} right after the last one stamped up to ${literal(iso(point.at))}, so the restored state ends at the segment before them`,
  ];
}

/** The generation of `point` as the restore rebuilds it: without the segments from the first number in `cut` on. */
export function buildable(point: ReplicaPoint): Generation {
  const first = point.cut[0];
  return first === undefined ? point.generation : segmentsBelow(point.generation, first);
}
