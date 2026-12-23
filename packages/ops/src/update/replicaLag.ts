import { OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { literal, fixedText } from "../redact.ts";
import { listGenerations, readAcknowledgement, type Promoted } from "../replica.ts";
import { appClock, type ServerClock } from "../serverTime.ts";
import type { UpdateContext } from "./types.ts";

/** Whether an instance of the release runs (null when that cannot be read), and why the replica does not prove that it shows what the release wrote until now; null when it does or no instance runs. */
export interface ReplicaLag {
  running: boolean | null;
  cause: OpsError | null;
}

async function lagCause(ctx: UpdateContext, promoted: Pick<Promoted, "generation" | "nonce">, clock: ServerClock): Promise<OpsError | null> {
  const prefix = ctx.env.app.replicaPrefix;
  const seconds = ctx.update.syncWindowSeconds;
  if ((await readAcknowledgement(ctx.app, prefix, promoted)) !== "applied") return new OpsError(fixedText`the running release has not acknowledged generation ${literal(promoted.generation)} within ${seconds} s (update.syncWindowSeconds), so the replica shows nothing of what it saved`, 1, `gen/${promoted.generation}`);
  const own = (await listGenerations(ctx.app, prefix)).filter((g) => g.name > promoted.generation);
  const newest = Math.max(...own.flatMap((g) => [...(g.snapshot === null ? [] : [g.snapshot]), ...g.segments]).map((info) => info.lastModified));
  if (!Number.isFinite(newest)) return new OpsError(fixedText`the running release has written no generation of its own into the replica within ${seconds} s (update.syncWindowSeconds), so the replica shows nothing of what it saved`, 1, prefix);
  if (newest >= clock.now() - seconds * 1000) return null;
  return new OpsError(fixedText`the newest object of the running release in the replica is from ${literal(new Date(newest).toISOString())}, more than ${seconds} s ago (update.syncWindowSeconds); a release that saves nothing writes no object either, so the replica does not show whether anything was saved since`, 1, prefix);
}

/**
 * Whether the replica shows what the release that started on the generation `promoted` wrote until now. While an
 * instance runs, that needs its `applied.json` and an object of a generation of its own no older than
 * `update.syncWindowSeconds` by the store's clock. With `wait` it reads again until that window ended or no instance
 * runs any more, since a release syncs only at the interval of `replication.sync`.
 */
export async function replicaLag(ctx: UpdateContext, promoted: Pick<Promoted, "generation" | "nonce">, wait: boolean): Promise<ReplicaLag> {
  const clock = await appClock(ctx);
  const deadline = ctx.clock() + ctx.update.syncWindowSeconds * 1000;
  const sleep = ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let told = false;
  for (;;) {
    const running = await ctx.target.status().then((status) => status.instances > 0, (cause: unknown) => {
      if (cause instanceof Interrupted) throw cause;
      return null;
    });
    const cause = running === false ? null : await lagCause(ctx, promoted, clock);
    if (cause === null || !wait || ctx.clock() >= deadline) return { running, cause };
    if (!told) ctx.out.info(fixedText`the replica does not show yet what the running release wrote until now; waiting up to ${ctx.update.syncWindowSeconds} s for its next sync`);
    told = true;
    await sleep(ctx.poll.delayMs ?? 1000);
  }
}
