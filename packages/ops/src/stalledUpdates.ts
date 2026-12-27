import type { OpsContext } from "./context.ts";
import { fixedText, literal } from "./redact.ts";
import { listUpdateRuns, readUpdateRun, RUN_STEP } from "./update/journal.ts";
import { nextCommandNow } from "./update/status.ts";
import { OPEN_STATES } from "./update/types.ts";

/**
 * Update runs of the environment that stand in an open state while none of their processes holds a lock with a recent
 * heartbeat: a process died or was cancelled midway. `liveRuns` holds the ids of the runs whose lock beats. Each entry
 * names the run, its state and the command it needs next.
 */
export async function stalledUpdateRuns(
  ctx: Pick<OpsContext, "app" | "backups" | "env" | "envName" | "location" | "poll" | "target">,
  liveRuns: ReadonlySet<string>,
): Promise<string[]> {
  const stalled: string[] = [];
  for (const entry of await listUpdateRuns(ctx, ctx.envName)) {
    const run = await readUpdateRun(ctx, entry.runId);
    if (!OPEN_STATES.has(run.state)) continue;
    const processes = new Set<string>([run.runId]);
    for (const record of run.records) {
      const process = record.data.process;
      if (record.step === RUN_STEP && typeof process === "string") processes.add(process);
    }
    if ([...processes].some((id) => liveRuns.has(id))) continue;
    const next = await nextCommandNow(ctx, run, entry.command);
    stalled.push(
      fixedText`update run ${literal(run.runId)} is ${literal(run.state)} and no process of it is running${next === null ? literal("") : fixedText`; next: ${next}`}`,
    );
  }
  return stalled;
}
