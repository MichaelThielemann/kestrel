import { reportUnchecked, type OpsContext } from "./context.ts";
import { buildDatabase, buildPoint, needsChecksums, type Aim, type Generation } from "./replica.ts";
import type { Workspace } from "./workspace.ts";

/** The database of a whole replica generation, in a file of the run's workspace that every caller shares and none changes. */
export interface Rebuilt extends Awaited<ReturnType<typeof buildDatabase>> {
  file: string;
}

const runs = new WeakMap<Workspace, Map<string, { objects: string; rebuilt: Rebuilt }>>();

const objectsOf = (generation: Generation): string => JSON.stringify([generation.snapshot, ...generation.segments].map((info) => (info === null ? null : [info.key, info.size, info.etag])));

/**
 * Rebuilds the whole `generation` like {@link buildDatabase}, or with `aim` `point` like {@link buildPoint}, and
 * reports objects without a checksum. A run that rebuilt the same objects of it before gets that file again and reads
 * none of them a second time; with `asBefore` it does not read the seal again either, for a caller that goes on with
 * the state of an earlier check because the replica cannot be read any more.
 */
export async function rebuildOnce(ctx: OpsContext, generation: Generation, aim: Aim = "newest", asBefore = false): Promise<Rebuilt> {
  const prefix = ctx.env.app.replicaPrefix;
  const known = runs.get(ctx.workspace) ?? new Map<string, { objects: string; rebuilt: Rebuilt }>();
  const objects = objectsOf(generation);
  const before = known.get(generation.name);
  if (before?.objects === objects && (asBefore || !(await needsChecksums(ctx.app, prefix, generation)) || before.rebuilt.unverified === 0)) return before.rebuilt;
  const file = ctx.workspace.path(`${generation.name}-${generation.segments.length}.source.db`);
  const built = aim === "point" ? await buildPoint(ctx.app, prefix, generation, file, null, ctx.replicaSigningKey) : await buildDatabase(ctx.app, prefix, generation, file, undefined, ctx.replicaSigningKey);
  reportUnchecked(ctx, built);
  const rebuilt = { ...built, file };
  runs.set(ctx.workspace, known.set(generation.name, { objects, rebuilt }));
  return rebuilt;
}
