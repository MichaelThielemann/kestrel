import { OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { literal, fixedText } from "../redact.ts";
import { listGenerations, markerKey, readAcknowledgement } from "../replica.ts";
import { appClock, type ServerClock } from "../serverTime.ts";
import { readSyncedProof } from "./syncedProof.ts";
import type { UpdateContext } from "./types.ts";

/** Whether an instance of the release runs (null when that cannot be read), and why the replica does not prove that it shows what the release wrote until now; null when it does or no instance runs. */
export interface ReplicaLag {
  running: boolean | null;
  cause: OpsError | null;
}

/** The generation a running release started on. `nonce` is null when its start is not looked for, as for an accepted release, which has restarted on generations of its own since. */
export interface StartedOn {
  generation: string;
  nonce: string | null;
}

/** How {@link replicaLag} reads the replica. */
export interface LagOptions {
  /** Read again until the replica is current, `update.syncWindowSeconds` ended or no instance runs any more. */
  wait: boolean;
  /** A newest generation with a seal is not current: an instance that ended wrote it, so the one that runs has shipped nothing yet. */
  refuseSealed: boolean;
}

async function lagCause(
  ctx: UpdateContext,
  startedOn: StartedOn,
  clock: ServerClock,
  { wait, refuseSealed }: LagOptions,
): Promise<OpsError | null> {
  const prefix = ctx.env.app.replicaPrefix;
  const seconds = ctx.update.syncWindowSeconds;
  const { generation, nonce } = startedOn;
  const until = wait ? fixedText`within ${seconds} s (update.syncWindowSeconds)` : literal("yet");
  if (nonce !== null && (await readAcknowledgement(ctx.app, prefix, { generation, nonce })) !== "applied")
    return new OpsError(
      fixedText`the running release has not acknowledged generation ${literal(generation)} ${until}, so the replica shows nothing of what it saved`,
      1,
      `gen/${generation}`,
    );
  const own = (await listGenerations(ctx.app, prefix)).filter((g) => g.name > generation);
  const newest = Math.max(
    ...own
      .flatMap((g) => [...(g.snapshot === null ? [] : [g.snapshot]), ...g.segments])
      .map((info) => info.lastModified),
  );
  if (!Number.isFinite(newest))
    return new OpsError(
      fixedText`the running release has written no generation of its own into the replica ${until}, so the replica shows nothing of what it saved`,
      1,
      prefix,
    );
  const newestOwn = own.at(-1);
  if (
    refuseSealed &&
    nonce !== null &&
    newestOwn !== undefined &&
    (await ctx.app.get(markerKey(prefix, newestOwn.name, "sealed"))) !== null
  )
    return new OpsError(
      fixedText`the running release has shipped nothing ${until} since an instance of it stopped in order and sealed generation ${literal(newestOwn.name)}, so the replica does not show whether anything was saved since`,
      1,
      `gen/${newestOwn.name}`,
    );
  const synced =
    newestOwn === undefined
      ? { at: null, later: null, cause: null }
      : await readSyncedProof(ctx.app, prefix, newestOwn);
  if (synced.cause !== null) return synced.cause;
  const shown = synced.at === null ? newest : Math.max(synced.at, synced.later ?? 0);
  if (shown >= clock.now() - seconds * 1000) return null;
  if (synced.at !== null)
    return new OpsError(
      fixedText`the last complete sync of the running release that the replica shows is from ${literal(new Date(synced.at).toISOString())}, more than ${seconds} s ago (update.syncWindowSeconds), so the replica does not show whether anything was saved since`,
      1,
      prefix,
    );
  return new OpsError(
    fixedText`the newest object of the running release in the replica is from ${literal(new Date(newest).toISOString())}, more than ${seconds} s ago (update.syncWindowSeconds); a release that saves nothing writes no object either, so the replica does not show whether anything was saved since`,
    1,
    prefix,
  );
}

/**
 * Whether the replica shows what the release that started on `startedOn` wrote until now. While an instance runs, that
 * needs its `applied.json` and, no older than `update.syncWindowSeconds` by the store's clock, a snapshot or a segment of a
 * generation of its own. Where the newest generation holds a {@link readSyncedProof | proof of a sync}, the start of that
 * sync counts instead, and beside it only a segment the proof does not count yet. A proof that the replica contradicts or
 * that cannot be read is a reason of its own, whatever else is recent. With `wait` it reads again until that window ended or no instance
 * runs any more, since a release syncs only at the interval of `replication.sync`.
 */
export async function replicaLag(ctx: UpdateContext, startedOn: StartedOn, options: LagOptions): Promise<ReplicaLag> {
  const clock = await appClock(ctx);
  const deadline = ctx.clock() + ctx.update.syncWindowSeconds * 1000;
  const sleep = ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let told = false;
  for (;;) {
    const running = await ctx.target.status().then(
      (status) => status.instances > 0,
      (cause: unknown) => {
        if (cause instanceof Interrupted) throw cause;
        return null;
      },
    );
    const cause = running === false ? null : await lagCause(ctx, startedOn, clock, options);
    if (cause === null || !options.wait || ctx.clock() >= deadline) return { running, cause };
    if (!told)
      ctx.out.info(
        fixedText`the replica does not show yet what the running release wrote until now; waiting up to ${ctx.update.syncWindowSeconds} s for its next sync`,
      );
    told = true;
    await sleep(ctx.poll.delayMs ?? 1000);
  }
}
