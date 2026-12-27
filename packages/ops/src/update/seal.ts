import { readSeal } from "../backup.ts";
import { listGenerations, type SealReport } from "../replica.ts";
import { runtimeOf } from "./plan.ts";
import type { UpdateContext } from "./types.ts";

/**
 * Waits after a stop until the newest replica generation's `sealed.json` shows in a listing, at most
 * `update.sealTimeoutSeconds` after `stoppedAt`, then classifies the stopped replica as `readSeal` does. The report
 * names the replication runtime `running` names (the running versions the run knows), or none; the target's versions
 * are not read. The seal is looked for by listing only, never by reading a key before it exists. The seal of a
 * generation in `sealedBefore` was there before the stop: it ends no wait, and a stop that leaves no other is unsealed.
 */
export async function waitForSeal(
  ctx: UpdateContext,
  stoppedAt: number,
  running: Readonly<Record<string, string>> | null = null,
  sealedBefore: readonly string[] = [],
): Promise<SealReport> {
  const prefix = ctx.env.app.replicaPrefix;
  const sleep = ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const deadline = stoppedAt + ctx.update.sealTimeoutSeconds * 1000;
  const delay = ctx.poll.delayMs ?? 1000;
  const attempts = Math.ceil((ctx.update.sealTimeoutSeconds * 1000) / Math.max(1, delay)) + 1;
  for (let i = 0; i < attempts; i++) {
    const newest = (await listGenerations(ctx.app, prefix)).at(-1);
    if (newest?.files["sealed.json"] !== undefined && !sealedBefore.includes(newest.name)) break;
    if (ctx.clock() >= deadline) break;
    await sleep(delay);
  }
  return readSeal(ctx, runtimeOf(running), sealedBefore);
}
