import { statfsSync, statSync } from "node:fs";
import { OpsError } from "../errors.ts";
import { fixedText, literal } from "../redact.ts";
import type { UpdateContext, UpdatePlan } from "./types.ts";

/**
 * How many times the size of the database a deploy of `plan` needs on the disk beside the copy of the replica the gate
 * works on, on the way to the new release and back: the database of the cutover backup, two copies that are worked on, and
 * what SQLite writes beside them; one more with storage migrations, whose result is no copy of the cutover any more.
 */
export const copiesAfterTheGate = (plan: Pick<UpdatePlan, "storage">): number => (plan.storage.length > 0 ? 5 : 4);

/** What to do when the disk of the working directory is too small. macOS has no variable that moves the directory. */
export const diskHint = (platform: NodeJS.Platform = process.platform): string =>
  platform === "darwin"
    ? fixedText`free space on the disk that holds the directory; on macOS it is always below ~/Library/Application Support/kestrel`
    : fixedText`free space on this machine, or let XDG_STATE_HOME name a directory on a larger disk`;

const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1_000_000)} MB`;

interface Shortage {
  message: string;
  hint: string;
}

function shortage(ctx: Pick<UpdateContext, "workspace">, database: string, plan: UpdatePlan): Shortage | null {
  const copies = copiesAfterTheGate(plan);
  const needed = statSync(database).size * copies;
  const disk = statfsSync(ctx.workspace.dir);
  const free = disk.bavail * disk.bsize;
  if (free >= needed) return null;
  return {
    message: fixedText`the disk of ${literal(ctx.workspace.dir)} has ${literal(megabytes(free))} free, and a deploy needs about ${literal(megabytes(needed))} there, ${copies} times the size of the database, for the copies it works on while the app is stopped`,
    hint: diskHint(),
  };
}

/** Ends a deploy with exit 1 before the stop when the disk of this machine cannot hold the copies of `database`, the copy of the replica, that a deploy of `plan` makes after it. */
export function refuseSmallDisk(ctx: Pick<UpdateContext, "workspace">, database: string, plan: UpdatePlan): void {
  const found = shortage(ctx, database, plan);
  if (found !== null) throw new OpsError(found.message, 1, "disk", { hint: found.hint });
}

/** Warns in `update prepare` when a deploy from this machine would end at {@link refuseSmallDisk}. */
export function warnSmallDisk(ctx: Pick<UpdateContext, "workspace" | "out">, database: string, plan: UpdatePlan): void {
  const found = shortage(ctx, database, plan);
  if (found !== null)
    ctx.out.warn(fixedText`${literal(found.message)}; a deploy from this machine ends before the stop`, {
      hint: found.hint,
    });
}
