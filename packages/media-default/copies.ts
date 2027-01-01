import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Runtime } from "./runtime.ts";
import type { MediaError, MediaItem } from "./types.ts";
import { COLLECTION, PUBLIC_COPY_HINT, REMOVING, TRASHED, UPDATE_ATTEMPTS } from "./constants.ts";
import { changedMeanwhile, isReady, sha256 } from "./helpers.ts";
import { publishedFileOf } from "./publicNames.ts";

/** What a settled public copy is: `written` now, there already (`kept`), `absent` because the item is not in the library, or not written because the original is `missing`; `held` when a call that replaces the file or uploads it settles the copy itself. */
export type CopyState = "written" | "kept" | "absent" | "missing" | "held";

/** The public copy of an original. `settle` brings it to what the row of the item says: the bytes of the original while the item is in the library, no copy otherwise. It looks at the row again after every write and removal, so the call that comes last leaves the copy right, whatever others did in between; the same holds for `drop`, which removes a file of the copy tree. */
export function createCopies(rt: Runtime) {
  const { config, blobs, db, logger } = rt.env;

  const keyOf = (item: MediaItem): string => rt.locations.copyKey(item.id, publishedFileOf(item).name);

  const sameState = (a: MediaItem, b: MediaItem | null): boolean =>
    b !== null &&
    a.status === b.status &&
    a.key === b.key &&
    (a.checksum ?? null) === (b.checksum ?? null) &&
    (a.trashVersion ?? null) === (b.trashVersion ?? null) &&
    (a.replaceClaim ?? null) === (b.replaceClaim ?? null);

  const sameBytes = (a: Uint8Array, b: Uint8Array | null): boolean => b !== null && Buffer.compare(a, b) === 0;

  const reread = (id: string): Promise<Result<MediaItem | null, MediaError>> =>
    db.findOne<MediaItem>(COLLECTION, { id });

  const settleReady = async (
    item: MediaItem,
    known: Uint8Array | undefined,
  ): Promise<Result<{ state: CopyState | null; wrote: boolean }, MediaError>> => {
    const repeat = (wrote: boolean) => ok({ state: null, wrote });
    const original = known === undefined ? await blobs.get(item.key) : ok(known);
    if (isErr(original)) return original;
    const data = original.value;
    if (data === null) {
      const still = await reread(item.id);
      if (isErr(still)) return still;
      if (!sameState(item, still.value)) return repeat(false);
      logger.error(
        `media/default: the original of ${item.id} is missing at ${item.key}, so its public copy was not written`,
        { id: item.id, key: item.key, hint: PUBLIC_COPY_HINT },
      );
      return ok({ state: "missing", wrote: false });
    }
    const key = keyOf(item);
    const held = await blobs.get(key);
    if (isErr(held)) return held;
    const kept = sameBytes(data, held.value);
    if (!kept) {
      const put = await blobs.put(key, data, { contentType: rt.locations.publishedTypeOf(item) });
      if (isErr(put)) return put;
    }
    if (known === undefined && sha256(data) !== item.checksum) {
      const again = await blobs.get(item.key);
      if (isErr(again)) return again;
      if (!sameBytes(data, again.value)) return repeat(!kept);
    }
    const after = await reread(item.id);
    if (isErr(after)) return after;
    return sameState(item, after.value) ? ok({ state: kept ? "kept" : "written", wrote: !kept }) : repeat(!kept);
  };

  const settle = async (
    read: MediaItem,
    bytes?: { checksum: string; data: Uint8Array },
  ): Promise<Result<CopyState, MediaError>> => {
    if (config.publicCopy === undefined) return ok("absent");
    let wrote = false;
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
      const found = await reread(read.id);
      if (isErr(found)) return found;
      const row = found.value;
      if (row !== null && (row.status === "uploading" || (isReady(row) && rt.rows.claimed(row)))) return ok("held");
      if (row !== null && isReady(row)) {
        const settled = await settleReady(row, row.checksum === bytes?.checksum ? bytes?.data : undefined);
        if (isErr(settled)) return settled;
        wrote ||= settled.value.wrote;
        const { state } = settled.value;
        if (state !== null) return ok(state === "kept" && wrote ? "written" : state);
        continue;
      }
      const key = keyOf(row ?? read);
      if (row === null) {
        const left = await blobs.get(key);
        if (isErr(left)) return left;
        if (left.value === null) return ok("absent");
        const cleared = await rt.holds.removeUnused(read.id, key);
        if (isErr(cleared)) return cleared;
        if (cleared.value) return ok("absent");
        continue;
      }
      if (row.status !== TRASHED) {
        const ended = await (row.status === REMOVING ? rt.holds.endRemoval(row) : rt.holds.failAsRead(row));
        if (isErr(ended)) return ended;
        if (ended.value) return ok("absent");
        continue;
      }
      const removed = await blobs.remove(key);
      if (isErr(removed)) return removed;
      const after = await reread(read.id);
      if (isErr(after)) return after;
      if (after.value?.status === TRASHED) return ok("absent");
    }
    return err(changedMeanwhile(read.id, "its public copy was not brought up to date"));
  };

  const drop = async (id: string, key: string): Promise<Result<boolean, MediaError>> => {
    const found = await reread(id);
    if (isErr(found)) return found;
    const row = found.value;
    if (row === null) return rt.holds.removeUnused(id, key);
    if (row.status === "uploading") return ok(false);
    if (keyOf(row) === key) {
      const settled = await settle(row);
      return isErr(settled) ? settled : ok(settled.value === "absent");
    }
    const removed = await blobs.remove(key);
    return isErr(removed) ? removed : ok(true);
  };

  return { settle, drop, keyOf };
}
