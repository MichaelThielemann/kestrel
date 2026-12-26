import { statfsSync, statSync } from "node:fs";
import { OpsError } from "../errors.ts";
import { fixedText, literal } from "../redact.ts";
import type { UpdateContext } from "./types.ts";

/** How many more copies of the database fit the disk of a deploy after the gate: the backup of the cutover and its check, the copy the release is started on, the copies of the migration and of the promotion, and the logs SQLite writes beside them. */
export const COPIES_AFTER_THE_GATE = 10;

const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1_000_000)} MB`;

interface Shortage {
  message: string;
  hint: string;
}

function shortage(ctx: Pick<UpdateContext, "workspace">, database: string): Shortage | null {
  const needed = statSync(database).size * COPIES_AFTER_THE_GATE;
  const disk = statfsSync(ctx.workspace.dir);
  const free = disk.bavail * disk.bsize;
  if (free >= needed) return null;
  return {
    message: fixedText`the disk of ${literal(ctx.workspace.dir)} has ${literal(megabytes(free))} free, and a deploy needs about ${literal(megabytes(needed))} there, ${COPIES_AFTER_THE_GATE} times the size of the database, for the copies it works on while the app is stopped`,
    hint: fixedText`free space on this machine, or let XDG_STATE_HOME name a directory on a larger disk`,
  };
}

/** Ends a deploy with exit 1 before the stop when the disk of this machine cannot hold the copies of `database`, the copy of the replica, that the deploy makes after it. */
export function refuseSmallDisk(ctx: Pick<UpdateContext, "workspace">, database: string): void {
  const found = shortage(ctx, database);
  if (found !== null) throw new OpsError(found.message, 1, "disk", { hint: found.hint });
}

/** Warns in `update prepare` when a deploy from this machine would end at {@link refuseSmallDisk}. */
export function warnSmallDisk(ctx: Pick<UpdateContext, "workspace" | "out">, database: string): void {
  const found = shortage(ctx, database);
  if (found !== null) ctx.out.warn(fixedText`${literal(found.message)}; a deploy from this machine ends before the stop`, { hint: found.hint });
}
