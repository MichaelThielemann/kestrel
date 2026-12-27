import type { OpsContext } from "./context.ts";
import { jsonBytes, keys, parseJsonOrNull } from "./layout.ts";
import { OpsError } from "./errors.ts";
import { fixedText } from "./redact.ts";
import { markerKey, namedByTimeAlone, type Generation } from "./replica.ts";
import { stableList } from "./store.ts";

/** Records in the backup location that this run places `generation`, before anything of it is written to the replica. */
export async function recordPlacement(ctx: OpsContext, generation: string): Promise<void> {
  await ctx.backups.put(
    ctx.location + keys.placement(ctx.envName, generation, ctx.runId),
    jsonBytes({ runId: ctx.runId, generation, at: ctx.clock() }),
    { contentType: "application/json" },
  );
}

async function placedGenerations(ctx: OpsContext): Promise<Set<string>> {
  const base = `${ctx.location}placements/${ctx.envName}/`;
  const placed = new Set<string>();
  for (const info of await stableList(ctx.backups, base, ctx.poll)) {
    const generation = info.key.slice(base.length).split("/")[0];
    if (generation !== undefined && generation !== "") placed.add(generation);
  }
  return placed;
}

/**
 * The newest generations of `gens` (oldest first) that a restore of this environment began to place and did not
 * finish: the tool recorded the placement, the generation holds no WAL segment, and neither the listing nor a read
 * shows its `origin.json`. Generations a runtime wrote, also ones that hold only a snapshot, never count.
 */
export async function unfinishedPlacements(ctx: OpsContext, gens: readonly Generation[]): Promise<string[]> {
  const placed = await placedGenerations(ctx);
  const unfinished: string[] = [];
  for (let i = gens.length - 1; i >= 0; i--) {
    const generation = gens[i];
    if (
      generation === undefined ||
      !placed.has(generation.name) ||
      generation.segments.length > 0 ||
      generation.files["origin.json"] !== undefined
    )
      break;
    if ((await ctx.app.get(markerKey(ctx.env.app.replicaPrefix, generation.name, "origin"))) !== null) break;
    unfinished.unshift(generation.name);
  }
  return unfinished;
}

/** Whether an update placed `generation`, as its `origin.json` names it. A generation a runtime wrote holds none, and one a restore or a rollback placed names another kind. */
export async function placedByUpdate(ctx: Pick<OpsContext, "app" | "env">, generation: string): Promise<boolean> {
  const data = await ctx.app.get(markerKey(ctx.env.app.replicaPrefix, generation, "origin"));
  const origin: unknown = data === null ? null : parseJsonOrNull(data);
  return typeof origin === "object" && origin !== null && Reflect.get(origin, "kind") === "upgrade";
}

type PlacementContext = Pick<OpsContext, "app" | "backups" | "envName" | "location" | "poll"> & {
  env: { app: Pick<OpsContext["env"]["app"], "replicaPrefix"> };
};
type PlacingRun = { runId: string; cutoverBackup: string | null };

async function recordedRuns(
  ctx: Pick<PlacementContext, "backups" | "envName" | "location" | "poll">,
  generation: string,
): Promise<string[]> {
  const base = `${ctx.location}placements/${ctx.envName}/${generation}/`;
  const names = (await stableList(ctx.backups, base, ctx.poll)).map((info) => info.key.slice(base.length));
  return names
    .filter((name) => name.endsWith(".json") && !name.includes("/"))
    .map((name) => name.slice(0, -".json".length));
}

const readOrigin = async (
  ctx: Pick<PlacementContext, "app" | "env">,
  generation: Generation,
): Promise<object | null> => {
  const data = await ctx.app.get(markerKey(ctx.env.app.replicaPrefix, generation.name, "origin"));
  const origin: unknown = data === null ? null : parseJsonOrNull(data);
  return typeof origin === "object" ? origin : null;
};

/** The newest of `gens` (oldest first) that a tool placed and a release can start on, since it has its `origin.json`. */
export async function newestPlaced(
  ctx: Pick<PlacementContext, "app" | "env">,
  gens: readonly Generation[],
): Promise<Generation | null> {
  for (const generation of [...gens].reverse())
    if (namedByTimeAlone(generation.name) && (await readOrigin(ctx, generation)) !== null) return generation;
  return null;
}

async function placementOf(
  ctx: PlacementContext,
  generation: Generation,
  run: PlacingRun,
): Promise<"whole" | "cut-off" | null> {
  if (!namedByTimeAlone(generation.name)) return null;
  const recorded = await recordedRuns(ctx, generation.name);
  if (recorded.length > 0 && !recorded.includes(run.runId)) return null;
  const origin = await readOrigin(ctx, generation);
  if (origin === null) return generation.segments.length === 0 ? "cut-off" : null;
  return Reflect.get(origin, "kind") === "upgrade" || Reflect.get(origin, "source") === run.cutoverBackup
    ? "whole"
    : null;
}

/**
 * What update run `run` placed into the replica after generation `source`, by the generations `gens` (oldest first):
 * `cut-off` when the newest one is a placement of the run without its `origin.json`, on which no runtime from 6 on
 * starts; `whole` when the release it promoted or its cutover backup again is among them; null otherwise. A restore
 * someone ran by hand is none of the run's, also of that cutover backup: it records its placement under its own run
 * id, a deploy under the one of its run, and a rollback records none.
 */
export async function placedSince(
  ctx: PlacementContext,
  run: PlacingRun,
  source: string,
  gens: readonly Generation[],
): Promise<"whole" | "cut-off" | null> {
  const since = gens.filter((generation) => generation.name > source).reverse();
  for (const [index, generation] of since.entries()) {
    const placed = await placementOf(ctx, generation, run);
    if (placed === "whole" || (placed === "cut-off" && index === 0)) return placed;
  }
  return null;
}

const JOURNAL_KEY = /(\d{6})-(.+)-(?:started|done|failed|skipped)\.json$/;

async function startedAfterPromote(ctx: OpsContext, runId: string): Promise<boolean> {
  const steps = (await stableList(ctx.backups, `${ctx.location}runs/${runId}/`, ctx.poll)).flatMap((info) => {
    const m = JOURNAL_KEY.exec(info.key);
    return m ? [{ seq: Number(m[1]), step: m[2] ?? "" }] : [];
  });
  const promoted = Math.min(...steps.filter((entry) => entry.step === "promote").map((entry) => entry.seq));
  return steps.some((entry) => entry.step === "start" && (!Number.isFinite(promoted) || entry.seq > promoted));
}

/**
 * Whether a restore of this environment recorded the placement of `generation` and none of the runs that placed it
 * started the app afterwards, as their journals show. Only then is a generation without segments the whole database.
 */
export async function placedUnstarted(ctx: OpsContext, generation: string): Promise<boolean> {
  const runs = await recordedRuns(ctx, generation);
  if (runs.length === 0) return false;
  for (const runId of runs) if (await startedAfterPromote(ctx, runId)) return false;
  return true;
}

/** Refuses with a message naming the restore to run again when the newest generation is an unfinished placement. */
export async function refuseUnfinishedPlacement(ctx: OpsContext, gens: readonly Generation[]): Promise<void> {
  const unfinished = await unfinishedPlacements(ctx, gens);
  const newest = unfinished.at(-1);
  if (newest !== undefined)
    throw new OpsError(unfinishedMessage(newest), 1, `${ctx.env.app.replicaPrefix}gen/${newest}`, {
      hint: fixedText`run that restore again`,
    });
}

/** The problem `status` and a refused backup name for an unfinished placement. */
export function unfinishedMessage(generation: string): string {
  return `generation ${generation} is an unfinished placement of a restore that failed, and nothing confirmed that it is complete; running that restore again completes it`;
}
