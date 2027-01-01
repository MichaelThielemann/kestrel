import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Runtime } from "./runtime.ts";
import type { MediaError, MediaItem } from "./types.ts";
import { COLLECTION, LIVE, MAX_SUFFIX, READY, REMOVING, TRASHED, UPDATE_ATTEMPTS } from "./constants.ts";
import { isReady, keyFor, nextUpdatedAt } from "./helpers.ts";
import { suffixedName } from "./nameLength.ts";

export function createRemoval(rt: Runtime) {
  const { db, now } = rt.env;

  const removeItem = async (id: string): Promise<Result<void, MediaError>> => {
    const deleted = await rt.holds.deleteItem(id);
    if (isErr(deleted)) return deleted;
    if (deleted.value) return ok();
    rt.holds.logLeft(id, await rt.holds.clearUnused(id));
    return ok();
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
      const finished = await rt.holds.deleteItem(item.id, { only: [REMOVING] });
      if (isErr(finished)) return finished;
    }
    return ok(present);
  };

  return { removeItem, bringBack, trashOne, moveToFolder, finishRemoving };
}
