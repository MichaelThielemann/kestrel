import type { OpsContext } from "./context.ts";
import { OpsError } from "./errors.ts";
import { fixedText } from "./redact.ts";
import { Interrupted } from "./interrupt.ts";
import { keys } from "./layout.ts";
import type { Output } from "./output.ts";
import { MAX_SKEW_MS, promotionName, stableGenerations, type PollOptions } from "./replica.ts";
import type { ObjectStore } from "./store.ts";

/** The store's clock relative to this machine's. */
export interface ServerClock {
  /** Local clock minus server clock, in milliseconds. */
  skewMs: number;
  /** The server's time now, estimated from the local clock and the skew. */
  now: () => number;
}

const warned = new WeakSet<Output>();

/** Warns on `out` that the probe `key` could not be deleted, once per output for every kind of probe. */
export function leftoverProbe(out: Output | undefined, key: string, kind: "clock" | "protection" = "clock"): void {
  if (out === undefined || warned.has(out)) return;
  warned.add(out);
  out.warn(
    `the ${kind} probe ${key} could not be deleted with the tool's credentials; the ${kind === "clock" ? "measurement" : "result"} holds, and the probe stays in the store`,
    { hint: fixedText`run backup prune with credentials that may delete there; it removes stale probes` },
  );
}

/**
 * Measures the store's clock from the `LastModified` of a freshly written probe below `location`, found by listing (a
 * listing reports milliseconds, a HEAD only seconds) and listed again until it shows up, since a listing may lag
 * behind the write. The probe is deleted afterwards; a delete that fails does not fail the measurement and is warned
 * about on `out` once per output, since `backup prune` removes stale probes. A store with its own `serverTime`
 * measures it that way.
 */
export async function serverClock(
  store: ObjectStore,
  location: string,
  runId: string,
  clock: () => number,
  poll: PollOptions = {},
  out?: Output,
): Promise<ServerClock> {
  if (store.serverTime !== undefined) {
    const { skewMs, leftover } = await store.serverTime(location, clock, poll);
    if (leftover !== undefined) leftoverProbe(out, leftover);
    return { skewMs, now: () => clock() - skewMs };
  }
  const key = location + keys.probe(runId);
  const before = clock();
  await store.put(key, new TextEncoder().encode(String(before)), { contentType: "text/plain" });
  const after = clock();
  const sleep = poll.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let measured: ServerClock | null = null;
  try {
    for (let i = 0; i < (poll.attempts ?? 30) && measured === null; i++) {
      const found = (await store.list(key)).find((info) => info.key === key);
      if (found) {
        const skewMs = Math.round((before + after) / 2) - found.lastModified;
        measured = { skewMs, now: () => clock() - skewMs };
      } else await sleep(poll.delayMs ?? 1000);
    }
  } finally {
    await store.delete(key).catch((cause: unknown) => {
      if (cause instanceof Interrupted) throw cause;
      leftoverProbe(out, key);
    });
  }
  if (measured === null)
    throw new OpsError(
      `the store's clock cannot be read: the probe ${key} was written, but ${poll.attempts ?? 30} listings did not show it`,
      1,
      key,
      { hint: fixedText`run the command again; when it stays so, check that the credentials may list there` },
    );
  return measured;
}

/**
 * The clock of the store the replica lives in, which names and orders its generations. The probe goes to the backup
 * location when that shares the app's store, otherwise below the replica prefix, outside the `gen/` keys a runtime
 * reads.
 */
export function appClock(
  ctx: Pick<OpsContext, "app" | "env" | "location" | "runId" | "clock" | "poll" | "out">,
): Promise<ServerClock> {
  const location = ctx.env.backups.storage === undefined ? ctx.location : ctx.env.app.replicaPrefix;
  return serverClock(ctx.app, location, ctx.runId, ctx.clock, ctx.poll, ctx.out);
}

/**
 * Measures the clock of the app's store ({@link appClock}) and refuses with exit 1 what a promotion from this machine
 * would refuse later: a clock more than {@link MAX_SKEW_MS} off the store's (element `clock`), or a newest replica
 * generation stamped more than that after the store's time (element `gen/<name>`). An update runs it before it stops
 * the app, so a refusal leaves production as it was. Resolves to the measured clock.
 */
export async function checkClockForPromotion(
  ctx: Pick<OpsContext, "app" | "env" | "location" | "runId" | "clock" | "poll" | "out">,
): Promise<ServerClock> {
  const clock = await appClock(ctx);
  if (Math.abs(clock.skewMs) > MAX_SKEW_MS)
    throw new OpsError(
      `this machine's clock is ${Math.round(Math.abs(clock.skewMs) / 1000)} s off the store's (limit ${MAX_SKEW_MS / 1000} s), so it cannot promote a generation, whose name is a time`,
      1,
      "clock",
      {
        hint: fixedText`set the clock of this machine, or run the command from one whose clock is within ${MAX_SKEW_MS / 1000} s of the store's`,
      },
    );
  promotionName(await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll), clock.now());
  return clock;
}

/**
 * Waits until this machine and the store (`clock`) are both a second past `at`, the time that names the generation the
 * app starts from next, so that everything the app writes is dated after it.
 */
export async function waitUntilStartable(
  ctx: Pick<OpsContext, "clock" | "poll">,
  at: number,
  clock: ServerClock,
): Promise<void> {
  const sleep = ctx.poll.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const behind = (): number => at + 1000 - Math.min(clock.now(), ctx.clock());
  while (behind() > 0) await sleep(Math.min(1000, behind()));
}

/** True for a refusal of {@link checkClockForPromotion}, or of a promotion for the same reasons. */
export function isClockRefusal(error: unknown): boolean {
  return error instanceof OpsError && (error.element === "clock" || error.element?.startsWith("gen/") === true);
}
