import { randomUUID } from "node:crypto";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type { MediaError, MediaItem, RowClaim } from "./types.ts";
import { COLLECTION, READY } from "./constants.ts";
import { sha256 } from "./helpers.ts";

const HOLD_ATTEMPTS = 3;

/** Whether the last holder of a claim on the row wrote the bytes with this checksum in place of the recorded ones, which show the same. */
export const writtenUnder = (item: Pick<MediaItem, "replaceClaim">, checksum: string): boolean =>
  item.replaceClaim?.endsWith(`:${checksum}`) === true;

/** The claim under which the original of an item is overwritten. `writes` is the checksum of bytes that show the same as the recorded ones: kept in the claim, it lets {@link writtenUnder} tell them from another file when the holder stopped before it recorded them. */
export function createClaims(rt: Runtime) {
  const { config, blobs, db, logger, now } = rt.env;

  const claim = async (item: MediaItem, writes?: string): Promise<Result<RowClaim | null, MediaError>> => {
    if (rt.rows.claimed(item)) return ok(null);
    const { id, key } = item;
    const token = writes === undefined ? randomUUID() : `${randomUUID()}:${writes}`;
    const span = config.uploadStaleAfterMs;
    const guard = {
      id,
      ...READY,
      key,
      checksum: item.checksum ?? { eq: null },
      updatedAt: { eq: item.updatedAt ?? null },
    };
    let until = now() + span;
    const taken = await db.updateMany<Document>(
      COLLECTION,
      { ...guard, replaceClaim: { eq: item.replaceClaim ?? null }, replaceUntil: { eq: item.replaceUntil ?? null } },
      { replaceClaim: token, replaceUntil: until },
    );
    if (isErr(taken)) return taken;
    if (taken.value === 0) return ok(null);

    const hold: RowClaim["hold"] = async () => {
      const found = await db.findOne<MediaItem>(COLLECTION, { id, replaceClaim: token });
      if (isErr(found) || found.value === null || until - now() > span / 2) return found;
      const next = now() + span;
      const renewed = await db.updateMany<Document>(COLLECTION, { id, replaceClaim: token }, { replaceUntil: next });
      if (isErr(renewed)) return renewed;
      if (renewed.value === 0) return ok(null);
      until = next;
      return found;
    };

    const leaveToOwner = async (): Promise<void> => {
      const withdrawn = await rt.holds.withdraw(id, [key], now() >= until);
      if (isErr(withdrawn))
        logger.error(`media/default: the file written for ${id}, which was deleted meanwhile, could not be removed`, {
          id,
          key,
          ...errorData(withdrawn.error),
          hint: "run media.reconcileDelete once the store answers again",
        });
    };

    const putBack = async (previous: Uint8Array | null): Promise<boolean> => {
      for (let attempt = 1; ; attempt += 1) {
        const held = await hold();
        if (isErr(held) && attempt < HOLD_ATTEMPTS) continue;
        if (isErr(held) && now() >= until) {
          logger.error(
            `media/default: ${key} was not restored after a failed replacement of ${id}, because the store did not say whether another call holds the item by now`,
            { id, key, ...errorData(held.error), hint: "replace the file of the item again" },
          );
          return false;
        }
        if (!isErr(held) && held.value === null) {
          await leaveToOwner();
          return true;
        }
        const restored =
          previous === null
            ? await blobs.remove(key)
            : await blobs.put(key, previous, { contentType: item.contentType });
        if (isErr(restored)) {
          logger.error(`media/default: could not restore ${key} after a failed replacement of ${id}`, {
            id,
            key,
            ...errorData(restored.error),
            hint: "replace the file of the item again",
          });
          return false;
        }
        const still = await hold();
        if (!isErr(still) && still.value === null) await leaveToOwner();
        return true;
      }
    };

    const release = async (settled: boolean): Promise<void> => {
      const released = await db.updateMany<Document>(
        COLLECTION,
        { id, replaceClaim: token },
        settled ? { replaceClaim: null, replaceUntil: null } : { replaceUntil: null },
      );
      if (isErr(released))
        logger.error(`media/default: could not release the claim on ${id}`, {
          id,
          ...errorData(released.error),
          hint: `it lapses by itself after uploadStaleAfterMs (${span} ms)`,
        });
    };

    return ok({
      hold,
      record: (patch) =>
        db.updateMany<Document>(
          COLLECTION,
          { ...guard, replaceClaim: { eq: token } },
          { ...patch, replaceClaim: null, replaceUntil: null },
        ),
      giveUp: async (written) => {
        const inherited = (item.replaceClaim ?? null) !== null;
        if (written === null) return release(!inherited);
        const { previous } = written;
        const restored = await putBack(previous);
        const asRecorded = previous !== null && sha256(previous) === item.checksum;
        await release(restored && (!inherited || asRecorded));
      },
    });
  };

  return { claim };
}
