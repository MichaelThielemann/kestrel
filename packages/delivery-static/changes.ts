import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import type { ObservedRead } from "@michaelthielemann/kestrel/reads";
import type { OutputRef } from "./keys.ts";
import type { ChangeRow, DeliveryError, Flight, StateRow, WithheldReason } from "./types.ts";
import { CHANGES, CHANGE_KEEP, CHANGE_PAGE, CHANGE_PRUNE_EVERY, SEQUENCE, SEQUENCE_TRIES, STATE } from "./constants.ts";
import { sequenceId, touches, transient } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createChanges(rt: Runtime) {
  const { db, logger } = rt.env;
  const { dbFailure } = rt.base;

  const readSequence = async (): Promise<Result<number, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: SEQUENCE });
    if (isErr(row)) return err(dbFailure(row.error));
    return ok(row.value?.seq ?? 0);
  };

  const nextSequence = async (): Promise<Result<number, DeliveryError>> => {
    for (let tries = 0; tries < SEQUENCE_TRIES; tries++) {
      const row = await db.findOne<StateRow>(STATE, { id: SEQUENCE });
      if (isErr(row)) return err(dbFailure(row.error));
      if (row.value === null) {
        const created = await db.createOne<StateRow>(STATE, { id: SEQUENCE, value: null, seq: 1, updatedAt: null });
        if (!isErr(created)) return ok(1);
        if (created.error.code !== "CONFLICT") return err(dbFailure(created.error));
        continue;
      }
      const current = row.value.seq;
      const bumped = await db.updateMany<StateRow>(STATE, { id: SEQUENCE, seq: current }, { seq: (current ?? 0) + 1 });
      if (isErr(bumped)) return err(dbFailure(bumped.error));
      if (bumped.value === 1) return ok((current ?? 0) + 1);
    }
    return err(transient("delivery/static: the change sequence kept moving – try again"));
  };

  const pruneChanges = async (newest: number): Promise<Result<void, DeliveryError>> => {
    if (newest <= CHANGE_KEEP) return ok();
    const pruned = await db.deleteMany(CHANGES, { id: { lte: sequenceId(newest - CHANGE_KEEP) } });
    if (isErr(pruned)) return err(dbFailure(pruned.error));
    return ok();
  };

  const recordChange = async (type: string, ids: readonly string[]): Promise<Result<void, DeliveryError>> => {
    const seq = await nextSequence();
    if (isErr(seq)) return seq;
    const written = await db.createOne<ChangeRow>(CHANGES, { id: sequenceId(seq.value), type, ids: [...ids] });
    if (isErr(written)) return err(dbFailure(written.error));
    if (seq.value % CHANGE_PRUNE_EVERY === 0) {
      const pruned = await pruneChanges(seq.value);
      if (isErr(pruned))
        logger.error(
          "delivery/static: could not prune the change log, the next prune removes the rows",
          errorData(pruned.error),
        );
    }
    return ok();
  };

  const startFlight = async (): Promise<Result<Flight, DeliveryError>> => {
    const since = await readSequence();
    if (isErr(since)) return since;
    return ok({ since: since.value });
  };

  const overlapped = async (
    flight: Flight,
    self: OutputRef,
    reads: readonly ObservedRead[] | null,
    livePath: string | null,
    withheld: WithheldReason | null,
  ): Promise<Result<boolean, DeliveryError>> => {
    let last = sequenceId(flight.since);
    for (;;) {
      const page = await db.findMany<ChangeRow>(
        CHANGES,
        { id: { gt: last } },
        { sort: { id: "asc" }, limit: CHANGE_PAGE },
      );
      if (isErr(page)) return err(dbFailure(page.error));
      for (const change of page.value.items) if (touches(reads, change, self, livePath, withheld)) return ok(true);
      const tail = page.value.items.at(-1);
      if (page.value.items.length < CHANGE_PAGE || tail === undefined) break;
      last = tail.id;
    }
    const newest = await readSequence();
    if (isErr(newest)) return newest;
    return ok(newest.value - CHANGE_KEEP > flight.since);
  };

  return { readSequence, nextSequence, pruneChanges, recordChange, startFlight, overlapped };
}
