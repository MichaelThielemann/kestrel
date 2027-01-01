import { randomUUID } from "node:crypto";
import type { Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { ItemLease, Lease, Variant } from "./types.ts";
import { SERVE_ROUNDS, UNDECODABLE } from "./helpers.ts";
import { ITEMS, VARIANTS } from "./collections.ts";
import { eligible } from "./generate.ts";
import type { Slot } from "./slots.ts";

export function createLeases(rt: Runtime) {
  const { config, db, logger, now, writerId } = rt.env;
  const { state } = rt;
  const { placingQueue, calls, itemTails, detections } = state;

  const notifyIdle = (): void => {
    const waiters = state.idleWaiters;
    state.idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const idle = (): Promise<void> =>
    state.loopActive ? new Promise((resolve) => state.idleWaiters.push(resolve)) : Promise.resolve();

  async function idlePlacing(): Promise<void> {
    while (placingQueue.size > 0) await Promise.allSettled([...placingQueue]);
  }

  async function idleItems(): Promise<void> {
    while (itemTails.size > 0) await Promise.all([...itemTails.values()]);
  }

  function exclusive<T>(mediaId: string, work: () => Promise<T>): Promise<T> {
    const previous = itemTails.get(mediaId) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    itemTails.set(mediaId, tail);
    void tail.then(() => {
      if (itemTails.get(mediaId) === tail) itemTails.delete(mediaId);
    });
    return run;
  }

  function tracked<T>(work: Promise<T>): Promise<T> {
    calls.add(work);
    const forget = (): void => {
      calls.delete(work);
    };
    work.then(forget, forget);
    return work;
  }

  function stopping(): boolean {
    return state.closed || state.quiesced;
  }

  function shuttingDown(): Result<never, KestrelError> {
    return err(failure("CONFLICT", "images: images are shutting down"));
  }

  async function acquire(mediaId: string): Promise<Result<Lease | null, KestrelError>> {
    state.claims += 1;
    const token = `${writerId}/${state.claims}`;
    const at = now();
    const found = await db.findOne<ItemLease>(ITEMS, { mediaId });
    if (isErr(found)) return found;
    const row = found.value;
    if (row === null) {
      const created = await db.createOne<ItemLease>(ITEMS, {
        mediaId,
        writer: token,
        writerUntil: at + config.staleAfterMs,
        request: "",
        redo: false,
        updatedAt: at,
      });
      if (!isErr(created)) return ok({ mediaId, token, request: "", redo: false });
      return created.error.code === "CONFLICT" ? ok(null) : created;
    }
    if (row.writer !== "" && row.writerUntil >= at) return ok(null);
    const taken = await db.updateMany<ItemLease>(
      ITEMS,
      { id: row.id, writer: row.writer, writerUntil: row.writerUntil, request: row.request },
      { writer: token, writerUntil: at + config.staleAfterMs, updatedAt: at },
    );
    if (isErr(taken)) return taken;
    return ok(taken.value === 1 ? { mediaId, token, request: row.request, redo: row.redo } : null);
  }

  async function ask(mediaId: string, redo = false): Promise<Result<string, KestrelError>> {
    const mark = { request: randomUUID(), updatedAt: now() };
    const asked = await db.updateMany<ItemLease>(ITEMS, { mediaId }, redo ? { ...mark, redo: true } : mark);
    return isErr(asked) ? asked : ok(mark.request);
  }

  async function askUnlessAsked(mediaId: string): Promise<Result<string | undefined, KestrelError>> {
    const mark = { request: randomUUID(), updatedAt: now() };
    const asked = await db.updateMany<ItemLease>(ITEMS, { mediaId, request: "" }, mark);
    if (isErr(asked)) return asked;
    if (asked.value === 1) return ok(mark.request);
    const renewed = await db.updateMany<ItemLease>(ITEMS, { mediaId, request: { ne: "" } }, mark);
    return isErr(renewed) ? renewed : ok(undefined);
  }

  async function leaveRequest(
    mediaId: string,
    { redo = false, own = "" }: { redo?: boolean; own?: string | undefined } = {},
  ): Promise<Result<string | undefined, KestrelError>> {
    const request = randomUUID();
    const mark = { request, updatedAt: now(), ...(redo ? { redo } : {}) };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const asked = await db.updateMany<ItemLease>(ITEMS, { mediaId, request: own }, mark);
      if (isErr(asked)) return asked;
      if (asked.value === 1) return ok(request);
      const renewed = await db.updateMany<ItemLease>(ITEMS, { mediaId }, mark);
      if (isErr(renewed)) return renewed;
      if (renewed.value === 1) return ok(undefined);
      const created = await db.createOne<ItemLease>(ITEMS, {
        mediaId,
        writer: "",
        writerUntil: 0,
        request,
        redo,
        updatedAt: now(),
      });
      if (!isErr(created)) return ok(request);
      if (created.error.code !== "CONFLICT") return created;
    }
    return ok(undefined);
  }

  async function renew(lease: Lease): Promise<Result<"held" | "requested" | "lost", KestrelError>> {
    const until = now() + config.staleAfterMs;
    const renewed = await db.updateMany<ItemLease>(
      ITEMS,
      { mediaId: lease.mediaId, writer: lease.token, request: lease.request },
      { writerUntil: until },
    );
    if (isErr(renewed)) return renewed;
    if (renewed.value === 1) return ok("held");
    const extended = await db.updateMany<ItemLease>(
      ITEMS,
      { mediaId: lease.mediaId, writer: lease.token },
      { writerUntil: until },
    );
    if (isErr(extended)) return extended;
    return ok(extended.value === 1 ? "requested" : "lost");
  }

  async function handBack(mediaId: string, redo: boolean): Promise<Result<void, KestrelError>> {
    const asked = await ask(mediaId, redo);
    if (isErr(asked)) return asked;
    scheduleConverge(mediaId);
    return ok(undefined);
  }

  async function mayWrite(lease: Lease, yieldToRequest: boolean): Promise<Result<boolean, KestrelError>> {
    const hold = await renew(lease);
    if (isErr(hold)) return hold;
    if (hold.value === "held" || (hold.value === "requested" && !yieldToRequest)) return ok(true);
    if (hold.value === "lost") {
      const handed = await handBack(lease.mediaId, false);
      if (isErr(handed)) return handed;
    }
    return ok(false);
  }

  async function wroteHeld(lease: Lease): Promise<Result<boolean, KestrelError>> {
    const hold = await renew(lease);
    if (isErr(hold)) return hold;
    if (hold.value !== "lost") return ok(true);
    const handed = await handBack(lease.mediaId, true);
    return isErr(handed) ? handed : ok(false);
  }

  async function putCopyHeld(
    lease: Lease,
    file: string,
    data: Uint8Array,
    contentType: string,
  ): Promise<Result<boolean | "lost", KestrelError>> {
    const may = await mayWrite(lease, false);
    if (isErr(may) || !may.value) return isErr(may) ? may : ok("lost");
    const put = await rt.copies.putCopy(lease.mediaId, file, data, contentType);
    if (isErr(put)) return put;
    const kept = await wroteHeld(lease);
    return isErr(kept) ? kept : put;
  }

  function asRead(row: Variant): Filter {
    return {
      id: row.id,
      key: row.key,
      spec: row.spec,
      state: row.state,
      crop: row.crop ?? null,
      attempts: row.attempts,
      renders: row.renders ?? null,
    };
  }

  async function updateAsRead(row: Variant, patch: Partial<Variant>): Promise<Result<Variant | null, KestrelError>> {
    const updated = await db.updateMany<Variant>(VARIANTS, asRead(row), patch);
    if (isErr(updated)) return updated;
    return ok(updated.value === 1 ? { ...row, ...patch } : null);
  }

  function withItem<T>(
    mediaId: string,
    work: (lease: Lease) => Promise<Result<T, KestrelError>>,
    handOver: () => Promise<Result<T, KestrelError>>,
    options: { slot?: Slot; asked?: string | undefined; takeIfLetGo?: boolean; serves?: boolean } = {},
  ): Promise<Result<T, KestrelError>> {
    return exclusive(mediaId, async (): Promise<Result<T, KestrelError>> => {
      const lease = await acquire(mediaId);
      if (isErr(lease)) return lease;
      if (lease.value === null) {
        const handed = await handOver();
        if (isErr(handed)) return handed;
        const asked = await ask(mediaId);
        if (isErr(asked) || options.takeIfLetGo !== true) return isErr(asked) ? asked : handed;
        const again = await acquire(mediaId);
        if (isErr(again) || again.value === null) return isErr(again) ? again : handed;
        return settleLease(again.value, await work(again.value), {
          slot: options.slot,
          owed: true,
          serves: options.serves,
        });
      }
      const held = lease.value;
      const owed = held.request !== "" && held.request !== options.asked;
      return settleLease(held, await work(held), { slot: options.slot, owed, serves: options.serves });
    });
  }

  function letGoPatch(lease: Lease, keepAsking: boolean): Partial<ItemLease> {
    const released = { writer: "", writerUntil: 0, updatedAt: now() };
    return keepAsking && lease.request === "" ? { ...released, request: randomUUID() } : released;
  }

  async function letGo<T>(
    lease: Lease,
    outcome: Result<T, KestrelError>,
    keepAsking: boolean,
  ): Promise<Result<T, KestrelError>> {
    const left = await db.updateMany<ItemLease>(
      ITEMS,
      { mediaId: lease.mediaId, writer: lease.token },
      letGoPatch(lease, keepAsking),
    );
    if (isErr(left))
      logger.error(`images: could not release media/${lease.mediaId}`, {
        mediaId: lease.mediaId,
        ...errorData(left.error),
      });
    return outcome;
  }

  async function leaveToRun<T>(
    lease: Lease,
    done: Result<T, KestrelError>,
    { reliedOn, owed }: { reliedOn: boolean; owed: boolean },
  ): Promise<Result<T, KestrelError>> {
    const keepAsking = !isErr(done) || (done.error.code !== "NOT_FOUND" && done.error.code !== "VALIDATION");
    let serving = reliedOn;
    for (let round = 0; round < SERVE_ROUNDS; round += 1) {
      const served = serving ? await converge(lease) : ok(undefined);
      if (isErr(served)) {
        logger.error(`images: media/${lease.mediaId} could not be placed again before its render`, {
          mediaId: lease.mediaId,
          ...errorData(served.error),
        });
        break;
      }
      const left = await db.updateMany<ItemLease>(
        ITEMS,
        { mediaId: lease.mediaId, writer: lease.token, request: lease.request },
        letGoPatch(lease, keepAsking),
      );
      if (isErr(left)) break;
      if (left.value === 1) {
        if (owed || serving) scheduleConverge(lease.mediaId);
        return done;
      }
      const found = await db.findOne<ItemLease>(ITEMS, { mediaId: lease.mediaId });
      if (isErr(found)) break;
      if (found.value === null || found.value.writer !== lease.token) return done;
      lease.request = found.value.request;
      lease.redo = found.value.redo;
      serving = true;
    }
    const left = await letGo(lease, done, keepAsking);
    if (owed || serving) scheduleConverge(lease.mediaId);
    return left;
  }

  async function settleLease<T>(
    lease: Lease,
    done: Result<T, KestrelError>,
    { slot, owed: owedAtStart, serves = false }: { slot: Slot | undefined; owed: boolean; serves: boolean | undefined },
  ): Promise<Result<T, KestrelError>> {
    if (isErr(done)) return leaveToRun(lease, done, { reliedOn: false, owed: false });
    let owed = owedAtStart;
    let repeated = false;
    for (;;) {
      if (!owed) {
        const released = await db.updateMany<ItemLease>(
          ITEMS,
          { mediaId: lease.mediaId, writer: lease.token, request: lease.request },
          { writer: "", writerUntil: 0, request: "", redo: false, updatedAt: now() },
        );
        if (isErr(released)) return letGo(lease, done, true);
        if (released.value === 1) return done;
      }
      const found = await db.findOne<ItemLease>(ITEMS, { mediaId: lease.mediaId });
      if (isErr(found)) return letGo(lease, done, true);
      if (found.value === null || found.value.writer !== lease.token) return done;
      const reliedOn = found.value.request !== lease.request;
      lease.request = found.value.request;
      lease.redo = found.value.redo;
      owed = false;
      if (stopping() || slot === undefined || repeated) return leaveToRun(lease, done, { reliedOn, owed: true });
      repeated = true;
      const converged = await converge(lease, slot);
      if (isErr(converged)) {
        if (serves) return letGo(lease, converged, true);
        logger.error(`images: media/${lease.mediaId} could not be placed and rendered again`, {
          mediaId: lease.mediaId,
          ...errorData(converged.error),
        });
        return letGo(lease, done, true);
      }
    }
  }

  async function converge(lease: Lease, slot?: Slot): Promise<Result<void, KestrelError>> {
    const mediaId = lease.mediaId;
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value === null) {
      const removed = await rt.removal.removeVariants(mediaId);
      return isErr(removed) ? removed : ok(undefined);
    }
    if (!eligible(media.value.contentType)) return ok(undefined);
    if (lease.redo && slot !== undefined) {
      const replanned = await rt.planning.replanItem(media.value, lease, { every: true });
      if (isErr(replanned)) return replanned;
      const stored = await rt.store.rowsOfItem(mediaId);
      if (isErr(stored)) return stored;
      const written = [...stored.value.values()].filter((row) => row.error !== UNDECODABLE).map((row) => row.id);
      const requeued =
        written.length === 0
          ? ok(0)
          : await db.updateMany<Variant>(
              VARIANTS,
              {
                id: { in: written },
                state: { in: ["done", "error", "failed"] },
                size: { in: state.effective.map((size) => size.name) },
              },
              replanned.value === "refused"
                ? { originalHash: "" }
                : { state: "pending", attempts: 0, error: null, errorCode: null, updatedAt: now() },
            );
      if (isErr(requeued)) return requeued;
    }
    const placed =
      slot === undefined && stopping() ? ok({ changed: false }) : await rt.planning.planItem(mediaId, lease);
    if (isErr(placed)) return placed;
    if (placed.value.changed) rt.store.raiseVariantsChanged([mediaId]);
    if (slot !== undefined) {
      const rendered = await rt.planning.generateOnce(mediaId, lease, slot);
      if (isErr(rendered)) return rendered;
    }
    if (config.publicCopy === undefined) return ok(undefined);
    const hidden = await rt.store.isHidden(mediaId);
    if (isErr(hidden)) return hidden;
    if (!hidden.value) return rt.copies.writeCopiesOf(mediaId, lease);
    const withdrawn = await rt.copies.removeAllCopies(mediaId);
    return isErr(withdrawn) ? withdrawn : ok(undefined);
  }

  function inBackground(mediaId: string, what: string, work: () => Promise<Result<unknown, KestrelError>>): void {
    if (state.closed) return;
    follow(
      mediaId,
      what,
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      }).then(work),
    );
  }

  function follow(mediaId: string, what: string, work: Promise<Result<unknown, KestrelError>>): void {
    const promise = work.then(
      (done) => {
        if (isErr(done))
          logger.error(`images: background ${what} for ${mediaId} failed`, { mediaId, ...errorData(done.error) });
      },
      (cause: unknown) => {
        logger.error(`images: background ${what} for ${mediaId} failed`, { mediaId, ...errorData(cause) });
      },
    );
    placingQueue.add(promise);
    void promise.finally(() => placingQueue.delete(promise));
  }

  function schedulePlacement(mediaId: string): void {
    inBackground(mediaId, "placement", async () => {
      const placed = await rt.planning.planIds([mediaId]);
      return isErr(placed) ? placed : rt.runs.generate(mediaId);
    });
  }

  function scheduleConverge(mediaId: string): void {
    inBackground(mediaId, "placement", () => rt.runs.serve(mediaId));
  }

  async function settleBackground(): Promise<void> {
    for (;;) {
      await Promise.all([...detections]);
      await idle();
      await idlePlacing();
      await idleItems();
      await Promise.allSettled([...calls]);
      if (
        calls.size === 0 &&
        detections.size === 0 &&
        !state.loopActive &&
        placingQueue.size === 0 &&
        itemTails.size === 0
      )
        return;
    }
  }

  return {
    notifyIdle,
    idle,
    idlePlacing,
    idleItems,
    exclusive,
    tracked,
    follow,
    stopping,
    shuttingDown,
    askUnlessAsked,
    leaveRequest,
    handBack,
    mayWrite,
    wroteHeld,
    putCopyHeld,
    updateAsRead,
    withItem,
    converge,
    schedulePlacement,
    settleBackground,
  };
}
