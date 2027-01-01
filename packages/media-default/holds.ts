import { randomUUID } from "node:crypto";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type { MediaReason } from "./reasons.ts";
import type { MediaError, MediaItem } from "./types.ts";
import { COLLECTION, REMOVING, UPDATE_ATTEMPTS } from "./constants.ts";
import { changedMeanwhile, isAvailable, sha256 } from "./helpers.ts";
import { publicTreeOf, publishedFileOf, urlNameOf } from "./publicNames.ts";

/** The claims under which the files of an id are deleted: while one is held, no upload takes the id, so a delete under way never reaches the files of a later one. An id without a row gets one for that time. The row goes before the last look at the files, so a call that stored one meanwhile and finds the claim leaves it to the holder. */
export function createHolds(rt: Runtime) {
  const { config, blobs, db, logger, now } = rt.env;

  const newClaim = () => ({ replaceClaim: randomUUID(), replaceUntil: now() + config.uploadStaleAfterMs });

  const asRead = (item: MediaItem): Filter => ({
    id: item.id,
    status: item.status,
    updatedAt: { eq: item.updatedAt ?? null },
    replaceClaim: { eq: item.replaceClaim ?? null },
  });

  const letGo = async (id: string, token: string): Promise<void> => {
    const freed = await db.updateMany<Document>(
      COLLECTION,
      { id, replaceClaim: token },
      { replaceClaim: null, replaceUntil: null },
    );
    if (isErr(freed))
      logger.error(`media/default: could not release the claim on ${id}`, {
        id,
        ...errorData(freed.error),
        hint: `it lapses by itself after uploadStaleAfterMs (${config.uploadStaleAfterMs} ms)`,
      });
  };

  const copyTrees = config.publicCopy === undefined ? [] : [publicTreeOf(config)];

  const filesUnder = async (
    id: string,
    trees: readonly string[] = [...copyTrees, config.prefix],
  ): Promise<Result<string[], MediaError>> => {
    const keys: string[] = [];
    for (const tree of trees) {
      const prefix = `${tree}${id}/`;
      const listed = await blobs.list(prefix);
      if (isErr(listed)) return listed;
      for (const { key } of listed.value)
        if (tree === config.prefix || !key.slice(prefix.length).includes("/")) keys.push(key);
    }
    return ok(keys);
  };

  const sweep = async (id: string, trees?: readonly string[]): Promise<Result<void, MediaError>> => {
    const left = await filesUnder(id, trees);
    if (isErr(left)) return left;
    for (const key of left.value) {
      const removed = await blobs.remove(key);
      if (isErr(removed)) return removed;
    }
    return ok();
  };

  const removeOwnFiles = async (item: MediaItem): Promise<Result<void, MediaError>> => {
    if (config.publicCopy !== undefined) {
      const droppedCopy = await blobs.remove(rt.locations.copyKey(item.id, publishedFileOf(item).name));
      if (isErr(droppedCopy)) return droppedCopy;
    }
    return blobs.remove(item.key);
  };

  const logLeft = (id: string, swept: Result<unknown, MediaError>): void => {
    if (!isErr(swept)) return;
    const data = errorData(swept.error);
    logger.error(
      `media/default: ${id} is deleted, but files left under its id could not be removed: ${swept.error.message}`,
      {
        id,
        ...data,
        hint: `${data.hint ?? "remove the cause in the blob store"}, then run media.reconcileDelete and media.syncPublic`,
      },
    );
  };

  const deleteHeld = async (item: MediaItem, token: string): Promise<Result<void, MediaError>> => {
    const removed = await removeOwnFiles(item);
    if (isErr(removed)) {
      await letGo(item.id, token);
      return removed;
    }
    const deleted = await db.deleteMany(COLLECTION, { id: item.id, status: REMOVING, replaceClaim: token });
    if (isErr(deleted)) {
      await letGo(item.id, token);
      return deleted;
    }
    logLeft(item.id, await clearUnused(item.id));
    return ok();
  };

  const deleteAsRead = async (item: MediaItem): Promise<Result<boolean, MediaError>> => {
    const held = newClaim();
    const taken = await db.updateMany<Document>(COLLECTION, asRead(item), { status: REMOVING, ...held });
    if (isErr(taken)) return taken;
    if (taken.value === 0) return ok(false);
    const deleted = await deleteHeld(item, held.replaceClaim);
    return isErr(deleted) ? deleted : ok(true);
  };

  const deleteItem = async (
    id: string,
    { takeOver = false, only }: { takeOver?: boolean; only?: ReadonlyArray<MediaItem["status"]> } = {},
  ): Promise<Result<boolean, MediaError>> => {
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) return found;
      if (found.value === null || only?.includes(found.value.status) === false) return ok(false);
      if (!takeOver && found.value.status === REMOVING && rt.rows.claimed(found.value))
        return err(
          failure("TRANSIENT", `media/default: ${id} is being deleted by another call`, {
            details: { reason: "delete-in-progress" satisfies MediaReason },
            hint: `delete it again if it is still there; a delete that broke off is free again after uploadStaleAfterMs (${config.uploadStaleAfterMs} ms) or a restart`,
          }),
        );
      const deleted = await deleteAsRead(found.value);
      if (isErr(deleted) || deleted.value) return deleted;
    }
    return err(changedMeanwhile(id, "it was not deleted"));
  };

  const failAsRead = async (item: MediaItem): Promise<Result<boolean, MediaError>> => {
    if (item.status === "failed" && rt.rows.claimed(item)) return ok(true);
    const left = await filesUnder(item.id);
    if (isErr(left)) return left;
    const held = left.value.length === 0 ? { replaceClaim: null, replaceUntil: null } : newClaim();
    const taken = await db.updateMany<Document>(COLLECTION, asRead(item), {
      status: "failed",
      ...(item.status === "failed" ? {} : { updatedAt: now() }),
      ...held,
    });
    if (isErr(taken)) return taken;
    if (taken.value === 0) return ok(false);
    if (held.replaceClaim === null) return ok(true);
    const swept = await sweep(item.id);
    await letGo(item.id, held.replaceClaim);
    return isErr(swept) ? swept : ok(true);
  };

  const whileUnused = async (
    id: string,
    key: string,
    work: () => Promise<Result<void, MediaError>>,
  ): Promise<Result<boolean, MediaError>> => {
    const held = newClaim();
    const at = now();
    const filename = urlNameOf(key);
    const reserved = await db.createOne<Document>(COLLECTION, {
      id,
      key: rt.locations.idKey(id, filename),
      filename,
      folder: "",
      location: null,
      contentType: "application/octet-stream",
      size: 0,
      status: REMOVING,
      createdAt: at,
      updatedAt: at,
      ...held,
    });
    if (isErr(reserved)) return reserved.error.code === "CONFLICT" ? ok(false) : reserved;
    const done = await work();
    const freed = await db.deleteMany(COLLECTION, { id, status: REMOVING, replaceClaim: held.replaceClaim });
    if (isErr(done)) return done;
    return isErr(freed) ? freed : ok(true);
  };

  const clearUnused = async (id: string, trees?: readonly string[]): Promise<Result<boolean, MediaError>> => {
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
      const left = await filesUnder(id, trees);
      if (isErr(left)) return left;
      const [first] = left.value;
      if (first === undefined) return ok(true);
      const cleared = await whileUnused(id, first, () => sweep(id, trees));
      if (isErr(cleared) || !cleared.value) return cleared;
    }
    return err(changedMeanwhile(id, "the files left under its id were not all removed"));
  };

  const removeUnused = async (id: string, key: string): Promise<Result<boolean, MediaError>> => {
    const removed = await whileUnused(id, key, () => blobs.remove(key));
    if (isErr(removed) || !removed.value || copyTrees.length === 0) return removed;
    const cleared = await clearUnused(id, copyTrees);
    return isErr(cleared) ? cleared : ok(true);
  };

  const warnOfOverwrite = async (
    item: MediaItem,
    keys: readonly string[],
    lapsed: boolean,
  ): Promise<Result<void, MediaError>> => {
    if (!isAvailable(item) || rt.rows.claimed(item) || item.checksum === null || !keys.includes(item.key)) return ok();
    const stored = await blobs.get(item.key);
    if (isErr(stored)) return stored;
    if (stored.value === null || sha256(stored.value) !== item.checksum)
      logger.error(
        lapsed
          ? `media/default: a call whose claim on ${item.id} had run out overwrote or removed the file recorded for it`
          : `media/default: a call that began before ${item.id} was deleted and stored again overwrote or removed the file recorded for it`,
        {
          id: item.id,
          key: item.key,
          hint: lapsed
            ? "replace the file of the item again; if the blob store is slow, raise uploadStaleAfterMs, since a claim can run out after half of it"
            : "replace the file of the item again",
        },
      );
    return ok();
  };

  const endRemoval = async (row: MediaItem): Promise<Result<boolean, MediaError>> =>
    rt.rows.claimed(row) ? ok(true) : deleteAsRead(row);

  const withdraw = async (id: string, keys: readonly string[], lapsed: boolean): Promise<Result<void, MediaError>> => {
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt += 1) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) return found;
      const row = found.value;
      if (row === null) {
        const cleared = await clearUnused(id);
        if (isErr(cleared)) return cleared;
        if (cleared.value) return ok();
      } else if (row.status === "failed") {
        const failed = await failAsRead(row);
        if (isErr(failed)) return failed;
        if (failed.value) return ok();
      } else if (row.status === REMOVING) {
        const ended = await endRemoval(row);
        if (isErr(ended)) return ended;
        if (ended.value) return ok();
      } else return warnOfOverwrite(row, keys, lapsed);
    }
    return err(changedMeanwhile(id, "its files were not removed"));
  };

  return { deleteAsRead, deleteItem, failAsRead, removeUnused, clearUnused, endRemoval, withdraw, logLeft };
}
