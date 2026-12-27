import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type { MediaError, MediaItem } from "./types.ts";
import {
  COLLECTION,
  LIVE,
  MAX_SUFFIX,
  PUBLIC_COPY_HINT,
  READY,
  REMOVING,
  TRASHED,
  UPDATE_ATTEMPTS,
} from "./constants.ts";
import { isReady, keyFor, nextUpdatedAt } from "./helpers.ts";
import { suffixedName } from "./nameLength.ts";
import { publicTreeOf, publishedFileOf } from "./publicNames.ts";

export function createRemoval(rt: Runtime) {
  const { config, blobs, db, logger, now } = rt.env;

  const sweep = async (id: string): Promise<Result<void, MediaError>> => {
    if (config.publicCopy !== undefined) {
      const treePrefix = `${publicTreeOf(config)}${id}/`;
      const listedCopy = await blobs.list(treePrefix);
      if (isErr(listedCopy)) return listedCopy;
      for (const info of listedCopy.value) {
        if (info.key.slice(treePrefix.length).includes("/")) continue;
        const removed = await blobs.remove(info.key);
        if (isErr(removed)) return removed;
      }
    }
    const privatePrefix = `${config.prefix}${id}/`;
    const listedBlob = await blobs.list(privatePrefix);
    if (isErr(listedBlob)) return listedBlob;
    for (const info of listedBlob.value) {
      const removed = await blobs.remove(info.key);
      if (isErr(removed)) return removed;
    }
    return ok();
  };

  const removeItem = async (id: string): Promise<Result<void, MediaError>> => {
    const found = await db.findOne<MediaItem>(COLLECTION, { id });
    if (isErr(found)) return found;
    if (found.value !== null) {
      const item = found.value;
      if (item.status !== REMOVING) {
        const ended = await db.updateMany(COLLECTION, { id }, { status: REMOVING });
        if (isErr(ended)) return ended;
      }
      if (config.publicCopy !== undefined) {
        const droppedCopy = await blobs.remove(rt.locations.copyKey(id, publishedFileOf(item).name));
        if (isErr(droppedCopy)) return droppedCopy;
      }
      const droppedBlob = await blobs.remove(item.key);
      if (isErr(droppedBlob)) return droppedBlob;
      const deleted = await db.deleteOne(COLLECTION, id);
      if (isErr(deleted)) return deleted;
    }
    const swept = await sweep(id);
    if (isErr(swept)) {
      const data = errorData(swept.error);
      logger.error(
        `media/default: ${id} is deleted, but files left under its id could not be removed: ${swept.error.message}`,
        {
          id,
          ...data,
          hint: `${data.hint ?? "remove the cause in the blob store"}, then run media.reconcileDelete and media.syncPublic`,
        },
      );
    }
    return ok();
  };

  const dropCopy = async (item: MediaItem): Promise<Result<void, MediaError>> => {
    if (config.publicCopy === undefined) return ok();
    return blobs.remove(rt.locations.copyKey(item.id, publishedFileOf(item).name));
  };

  const writeCopy = async (id: string): Promise<Result<void, MediaError>> => {
    if (config.publicCopy === undefined) return ok();
    const row = await rt.rows.readyRow(id);
    if (isErr(row) || row.value === null) return isErr(row) ? row : ok();
    const item = row.value;
    if (rt.rows.claimed(item))
      return err(
        failure("CONFLICT", `media/default: ${id} is being replaced, which writes its public copy`, {
          details: { reason: "replace-in-progress" },
        }),
      );
    const original = await blobs.get(item.key);
    if (isErr(original)) return original;
    if (original.value === null) {
      logger.error(
        `media/default: the original of ${item.id} is missing at ${item.key}, so its public copy was not written`,
        { id: item.id, key: item.key, hint: PUBLIC_COPY_HINT },
      );
      return ok();
    }
    const key = rt.locations.copyKey(item.id, publishedFileOf(item).name);
    const put = await blobs.put(key, original.value, { contentType: rt.locations.publishedTypeOf(item) });
    if (isErr(put)) return put;
    const still = await rt.rows.readyRow(id);
    if (isErr(still)) return still;
    if (still.value === null) return blobs.remove(key);
    return rt.rows.claimed(still.value)
      ? err(
          failure("CONFLICT", `media/default: ${id} began to be replaced while its public copy was written`, {
            details: { reason: "replace-in-progress" },
          }),
        )
      : ok();
  };

  const bringBackInto = async (
    read: MediaItem,
  ): Promise<Result<{ filename: string; version: number } | { changed: MediaItem } | null, MediaError>> => {
    const current = await db.findOne<MediaItem>(COLLECTION, { id: read.id });
    if (isErr(current)) return current;
    if (current.value?.status !== TRASHED) return ok(null);
    const item = current.value;
    const folderReady = await rt.locations.ensureFolder(item.folder);
    if (isErr(folderReady)) return folderReady;
    for (let attempt = 1; attempt <= MAX_SUFFIX; attempt += 1) {
      const filename = attempt === 1 ? item.filename : suffixedName(item.filename, attempt);
      const location = keyFor(item.folder, filename);
      const released = await rt.locations.releaseFailed(location);
      if (isErr(released)) return released;
      const taken = await rt.locations.locationTaken(location, item.id);
      if (isErr(taken)) return taken;
      if (taken.value) continue;
      const version = (item.trashVersion ?? 0) + 1;
      const restored = await db.updateMany<Document>(
        COLLECTION,
        { id: item.id, status: TRASHED, folder: item.folder, trashVersion: item.trashVersion },
        {
          status: "ready",
          trashedAt: null,
          location,
          filename,
          updatedAt: nextUpdatedAt(now(), item.updatedAt),
          trashVersion: version,
        },
      );
      if (isErr(restored)) {
        if (restored.error.code === "CONFLICT") continue;
        return restored;
      }
      if (restored.value > 0) return ok({ filename, version });
      const again = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
      if (isErr(again)) return again;
      return ok(again.value?.status === TRASHED ? { changed: again.value } : null);
    }
    return err(rt.locations.locationConflict(keyFor(item.folder, item.filename)));
  };

  const bringBack = async (
    read: MediaItem,
  ): Promise<Result<{ filename: string; version: number } | null, MediaError>> => {
    let item = read;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const back = await bringBackInto(item);
      if (isErr(back)) return back;
      const outcome = back.value;
      if (outcome === null || !("changed" in outcome)) return ok(outcome);
      item = outcome.changed;
    }
    return err(
      failure(
        "TRANSIENT",
        `media/default: ${read.id} was not restored, because other calls changed it during each of 3 attempts`,
      ),
    );
  };

  const trashOne = async (
    id: string,
  ): Promise<Result<{ item: MediaItem; version: number; unchanged: boolean } | null, MediaError>> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) return found;
      const item = found.value;
      if (item === null || (!isReady(item) && item.status !== TRASHED)) return ok(null);
      if (item.status === TRASHED) return ok({ item, version: item.trashVersion ?? 0, unchanged: true });
      const at = now();
      const version = (item.trashVersion ?? 0) + 1;
      const moved = await db.updateMany<Document>(
        COLLECTION,
        { id, ...READY, trashVersion: item.trashVersion },
        {
          status: TRASHED,
          trashedAt: at,
          location: null,
          updatedAt: nextUpdatedAt(at, item.updatedAt),
          trashVersion: version,
        },
      );
      if (isErr(moved)) return moved;
      if (moved.value > 0) return ok({ item, version, unchanged: false });
    }
    return err(
      failure(
        "TRANSIENT",
        `media/default: ${id} was not moved to the trash, because other calls changed it during each of 3 attempts`,
      ),
    );
  };

  const moveToFolder = async (read: MediaItem, folder: string): Promise<Result<void, MediaError>> => {
    let item: MediaItem | null = read;
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS && item !== null && item.status !== REMOVING; attempt += 1) {
      const moved: Result<number, MediaError> =
        item.status === TRASHED
          ? await db.updateMany<Document>(COLLECTION, { id: item.id, status: TRASHED }, { folder })
          : await db.updateMany<Document>(
              COLLECTION,
              { id: item.id, ...LIVE, updatedAt: { eq: item.updatedAt ?? null } },
              { folder, location: keyFor(folder, item.filename), updatedAt: nextUpdatedAt(now(), item.updatedAt) },
            );
      if (isErr(moved) || moved.value > 0) return isErr(moved) ? moved : ok();
      const again: Result<MediaItem | null, MediaError> = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
      if (isErr(again)) return again;
      item = again.value;
    }
    if (item === null || item.status === REMOVING) return ok();
    return err(
      failure(
        "TRANSIENT",
        `media/default: ${read.id} was not moved, because other calls changed it during each of ${UPDATE_ATTEMPTS} attempts`,
      ),
    );
  };

  const finishRemoving = async (items: readonly MediaItem[]): Promise<Result<MediaItem[], MediaError>> => {
    const present: MediaItem[] = [];
    for (const item of items) {
      if (item.status !== REMOVING) {
        present.push(item);
        continue;
      }
      const finished = await removeItem(item.id);
      if (isErr(finished)) return finished;
    }
    return ok(present);
  };

  return { removeItem, dropCopy, writeCopy, bringBack, trashOne, moveToFolder, finishRemoving };
}
