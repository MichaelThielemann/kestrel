import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { ItemLease, Lease, RunOptions, Variant } from "./types.ts";
import { ITEMS } from "./collections.ts";
import { eligible } from "./generate.ts";
import type { Slot, Place } from "./slots.ts";

/** How long a run waits for its slot before a warning is logged, and the least time between two such warnings. */
export const RENDER_WAIT_WARNING_MS = 60_000;

/** What a run does once it holds its slot. */
export interface Needs {
  /** Render the sizes that wait for it. */
  render?: true;
  /** Plan every row again from the original's current bytes, then render. */
  replan?: true;
  /** Place, render and write the public copies, also without an open request. */
  repair?: true;
}

/** A run that waits for its slot. Until it gets one, further calls for its picture join it. */
export interface WaitingRun {
  /** When the wait began, on the clock of `performance.now()`. */
  since: number;
  needs: Needs;
  place: Place;
  /** The request left on the item for this run: its mark, or `undefined` when it took over one that has to be served in full. */
  left: Promise<Result<string | undefined, KestrelError>> | null;
  done: Promise<Result<Variant[], KestrelError>>;
}

export function createRuns(rt: Runtime) {
  const { db, logger } = rt.env;
  const { state } = rt;
  const { slots, waitingRuns } = state;

  async function work(
    lease: Lease,
    needs: Needs,
    slot: Slot,
    own: string | undefined,
  ): Promise<Result<Variant[], KestrelError>> {
    const { mediaId } = lease;
    if (needs.replan) {
      const media = await rt.store.readMedia(mediaId);
      if (isErr(media)) return media;
      if (media.value !== null && eligible(media.value.contentType)) {
        const replanned = await rt.planning.replanItem(media.value, lease);
        if (isErr(replanned)) return replanned;
      }
    }
    if (needs.repair && (lease.request === "" || lease.request === own)) {
      const converged = await rt.leases.converge(lease, slot);
      if (isErr(converged)) return converged;
    }
    return needs.render || needs.replan ? rt.planning.generateOnce(mediaId, lease, slot) : ok([]);
  }

  async function handOver(mediaId: string, needs: Needs): Promise<Result<Variant[], KestrelError>> {
    if (needs.replan) {
      const handed = await rt.leases.handBack(mediaId, true);
      if (isErr(handed)) return handed;
    }
    return needs.render || needs.replan ? rt.store.currentVariants(mediaId) : ok([]);
  }

  async function runIn(
    slot: Slot,
    mediaId: string,
    needs: Needs,
    left: Promise<Result<string | undefined, KestrelError>> | null,
  ): Promise<Result<Variant[], KestrelError>> {
    try {
      const mark = left === null ? undefined : await left;
      if (mark !== undefined && isErr(mark))
        logger.error(`images: could not leave a request on media/${mediaId} while its render waited`, {
          mediaId,
          ...errorData(mark.error),
        });
      const own = mark === undefined || isErr(mark) ? undefined : mark.value;
      return await rt.leases.withItem(
        mediaId,
        (lease) => work(lease, needs, slot, own),
        () => handOver(mediaId, needs),
        { slot, asked: own, serves: needs.repair === true },
      );
    } finally {
      slot.release();
    }
  }

  async function waitAndRun(mediaId: string, run: WaitingRun): Promise<Result<Variant[], KestrelError>> {
    const slot = await run.place.granted;
    waitingRuns.delete(mediaId);
    if (slot !== null) return runIn(slot, mediaId, run.needs, run.left);
    const left = run.left === null ? ok(undefined) : await run.left;
    return isErr(left) ? left : rt.store.currentVariants(mediaId);
  }

  function leaveRequest(mediaId: string, run: WaitingRun, redo: boolean): void {
    const before = run.left;
    const left = rt.leases.exclusive(mediaId, async () => {
      const mark = before === null ? ok(undefined) : await before;
      return rt.leases.leaveRequest(mediaId, { redo, own: isErr(mark) ? undefined : mark.value });
    });
    left.catch(() => undefined);
    run.left = left;
  }

  let alarm: ReturnType<typeof setTimeout> | undefined;
  let nextWarningAt = 0;

  function warnOfLongWait(): void {
    const [longest] = waitingRuns;
    if (longest === undefined) return;
    const [mediaId, { since }] = longest;
    const waited = performance.now() - since;
    if (waited < RENDER_WAIT_WARNING_MS) return;
    nextWarningAt = performance.now() + RENDER_WAIT_WARNING_MS;
    const waitedSeconds = Math.round(waited / 1000);
    logWarn(
      logger,
      `images: the render of media/${mediaId} has waited ${waitedSeconds} s for its turn, ${waitingRuns.size} pictures wait; events-queue counts the wait as run time`,
      {
        mediaId,
        waitedSeconds,
        waiting: waitingRuns.size,
        hint: "put the pipelines that run images.generate or images.refresh into one lane, or raise lockTtlSeconds and runTimeoutSeconds above the wait",
      },
    );
  }

  function watchWaits(): void {
    const [longest] = waitingRuns.values();
    if (alarm !== undefined || longest === undefined) return;
    alarm = setTimeout(
      () => {
        alarm = undefined;
        warnOfLongWait();
        watchWaits();
      },
      Math.max(longest.since + RENDER_WAIT_WARNING_MS, nextWarningAt) - performance.now(),
    );
    alarm.unref();
  }

  function wait(mediaId: string, needs: Needs, fromRequest: boolean): WaitingRun {
    let run = waitingRuns.get(mediaId);
    if (run === undefined) {
      run = {
        since: performance.now(),
        needs: {},
        place: slots.wait(mediaId, fromRequest),
        left: null,
        done: Promise.resolve(ok([])),
      };
      waitingRuns.set(mediaId, run);
      run.done = rt.leases.tracked(waitAndRun(mediaId, run));
      watchWaits();
    } else if (fromRequest) run.place.promote();
    const redo = needs.replan === true && run.needs.replan !== true;
    if (redo || (needs.render && run.left === null)) leaveRequest(mediaId, run, redo);
    Object.assign(run.needs, needs);
    return run;
  }

  function runAtOnce(
    mediaId: string,
    needs: Needs,
    fromRequest: boolean,
  ): Promise<Result<Variant[], KestrelError>> | null {
    const slot = waitingRuns.has(mediaId) ? null : slots.take(mediaId, fromRequest);
    return slot === null ? null : rt.leases.tracked(runIn(slot, mediaId, needs, null));
  }

  async function look(
    mediaId: string,
  ): Promise<Result<{ rows: Variant[]; settled: boolean; placed: boolean }, KestrelError>> {
    const item = await db.findOne<ItemLease>(ITEMS, { mediaId });
    if (isErr(item)) return item;
    const asked = item.value !== null && item.value.request !== "";
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value === null || !eligible(media.value.contentType))
      return ok({ rows: [], settled: !asked, placed: true });
    const stored = await rt.store.rowsOfItem(mediaId);
    if (isErr(stored)) return stored;
    const rows = state.effective.flatMap((size) => stored.value.get(size.name) ?? []);
    const placed = rows.length === state.effective.length;
    const open = state.effective.some((size) => {
      const row = stored.value.get(size.name);
      return row !== undefined && rt.rendering.renderable(row, size);
    });
    return ok({ rows, settled: !asked && placed && !open, placed });
  }

  async function render(
    mediaId: string,
    needs: Needs,
    { fromRequest = false }: RunOptions,
  ): Promise<Result<Variant[], KestrelError>> {
    const running = runAtOnce(mediaId, needs, fromRequest);
    if (running !== null) return running;
    const found = await look(mediaId);
    if (isErr(found)) return found;
    if (found.value.settled && !needs.replan) return ok(found.value.rows);
    if (fromRequest && !found.value.placed) {
      const placed = await rt.planning.planIds([mediaId]);
      if (isErr(placed)) return placed;
    }
    const freed = runAtOnce(mediaId, needs, fromRequest);
    if (freed !== null) return freed;
    const joined = waitingRuns.has(mediaId);
    const run = wait(mediaId, needs, fromRequest);
    if (!fromRequest) return run.done;
    if (!joined) rt.leases.follow(mediaId, "render", run.done);
    const left = await run.left;
    return left !== null && isErr(left) ? left : rt.store.currentVariants(mediaId);
  }

  function serve(mediaId: string): Promise<Result<Variant[], KestrelError>> {
    return runAtOnce(mediaId, {}, false) ?? wait(mediaId, {}, false).done;
  }

  function repair(mediaId: string): Promise<Result<Variant[], KestrelError>> {
    return runAtOnce(mediaId, { repair: true }, false) ?? wait(mediaId, { repair: true }, false).done;
  }

  return {
    generate: (mediaId: string, options: RunOptions = {}) => render(mediaId, { render: true }, options),
    refresh: (mediaId: string, options: RunOptions = {}) => render(mediaId, { replan: true }, options),
    serve,
    repair,
  };
}
