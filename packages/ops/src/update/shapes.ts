import { runShapeMigrations } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import type { UpdateContext } from "./types.ts";

/**
 * `runShapeMigrations` within a run a signal can end: throws `Interrupted` when one arrived until the report is there.
 * A store call the signal ends reaches the migration as a failed one, so the report may name it as the failure, or a
 * migration may have gone on without that object.
 */
export async function migrateShapes(
  ctx: Pick<UpdateContext, "interrupt">,
  input: Parameters<typeof runShapeMigrations>[0],
): ReturnType<typeof runShapeMigrations> {
  const report = await runShapeMigrations(input);
  const interrupted = ctx.interrupt?.received() ?? null;
  if (interrupted !== null) throw interrupted;
  return report;
}
