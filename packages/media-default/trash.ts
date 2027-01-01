import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createEntryLoop } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { errorData } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type {
  Media,
  MediaError,
  MediaItem,
  MoveOutcome,
  PurgeFailure,
  PurgeOutcome,
  RestoreOutcome,
  TrashedItem,
  TrashOutcome,
  TrashSkipReason,
} from "./types.ts";
import { isLive, isReady, safeFolder } from "./helpers.ts";
import { COLLECTION, FOLDERS, REMOVING, TRASHED } from "./constants.ts";
import type { MediaReason } from "./reasons.ts";
import { searchMatches } from "./searchTexts.ts";

const beingDeleted = ({ details }: MediaError): boolean =>
  details?.reason === ("delete-in-progress" satisfies MediaReason);
const heldByOthers = (error: MediaError): boolean =>
  beingDeleted(error) || error.details?.reason === ("stale" satisfies MediaReason);

export function createTrash(rt: Runtime) {
  const { db, logger, now, retentionMs, writes } = rt.env;
  const notRestored = (item: MediaItem | null): TrashSkipReason =>
    item?.status === REMOVING ? "delete_started" : "not_found";

  const trash: Media["trash"] = async (ids) => {
    const outcome: MoveOutcome = { ids: [], unchanged: [], skipped: [], trashVersions: {} };
    let firstError: MediaError | null = null;
    for (const id of new Set(ids)) {
      const moved = await rt.removal.trashOne(id);
      if (isErr(moved)) {
        firstError ??= moved.error;
        rt.uploads.noteFailure(outcome, "failed", id, moved.error);
        continue;
      }
      if (moved.value === null) {
        outcome.skipped.push({ id, reason: "not_found" });
        continue;
      }
      if (moved.value.unchanged) outcome.unchanged.push(id);
      outcome.ids.push(id);
      outcome.trashVersions[id] = moved.value.version;
      const settled = await rt.copies.settle(moved.value.item);
      if (isErr(settled)) rt.uploads.noteFailure(outcome, "copyFailed", id, settled.error);
    }
    return outcome.ids.length === 0 && firstError !== null ? err(firstError) : ok(outcome);
  };

  const trashFolder: Media["trashFolder"] = async (path) => {
    const clean = safeFolder(path);
    if (isErr(clean)) return clean;
    if (clean.value === "") return ok(null);
    const exists = await rt.rows.folderExists(clean.value);
    if (isErr(exists)) return exists;
    const inSubtree = await rt.rows.subtreeItems(clean.value);
    if (isErr(inSubtree)) return inSubtree;
    const movable = inSubtree.value.filter((item) => isReady(item) || item.status === TRASHED).map((item) => item.id);
    if (!exists.value && movable.length === 0) return ok(null);
    const trashed = await trash(movable);
    if (isErr(trashed)) return trashed;
    for (const item of inSubtree.value) {
      if (isReady(item) || !isLive(item) || item.location === null) continue;
      const released = await rt.locations.releaseFailed(item.location);
      if (isErr(released)) return released;
    }
    const { copyFailed, failed } = trashed.value;
    const outcome = {
      path: clean.value,
      ids: trashed.value.ids,
      unchanged: trashed.value.unchanged,
      trashVersions: trashed.value.trashVersions,
      ...(copyFailed === undefined ? {} : { copyFailed }),
      ...(failed === undefined ? {} : { failed }),
    };
    if (failed !== undefined) return ok(outcome);
    const removed = await db.deleteMany(FOLDERS, { path: clean.value });
    if (isErr(removed)) return removed;
    const subfolderIds: string[] = [];
    const nested = await rt.rows.eachInSubtree<{ id: string; path: string }>(
      FOLDERS,
      "path",
      clean.value,
      async (row) => {
        subfolderIds.push(row.id);
        return ok();
      },
    );
    if (isErr(nested)) return nested;
    if (subfolderIds.length > 0) {
      const removedSubfolders = await db.deleteMany(FOLDERS, { id: { in: subfolderIds } });
      if (isErr(removedSubfolders)) return removedSubfolders;
    }
    return ok(outcome);
  };

  const restore: Media["restore"] = async (ids) => {
    const outcome: RestoreOutcome = { ids: [], unchanged: [], skipped: [], renamed: [], trashVersions: {} };
    let firstError: MediaError | null = null;
    const failed = (id: string, error: MediaError): void => {
      firstError ??= error;
      rt.uploads.noteFailure(outcome, "failed", id, error);
    };
    for (const id of new Set(ids)) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) {
        failed(id, found.error);
        continue;
      }
      const item = found.value;
      if (item === null || (!isReady(item) && item.status !== TRASHED)) {
        outcome.skipped.push({ id, reason: notRestored(item) });
        continue;
      }
      let version = item.trashVersion ?? 0;
      if (item.status === TRASHED) {
        const back = await rt.removal.bringBack(item);
        if (isErr(back)) {
          failed(id, back.error);
          continue;
        }
        if (back.value === null) {
          const again = await db.findOne<MediaItem>(COLLECTION, { id });
          if (isErr(again)) {
            failed(id, again.error);
            continue;
          }
          if (again.value === null || !isReady(again.value)) {
            outcome.skipped.push({ id, reason: notRestored(again.value) });
            continue;
          }
          outcome.unchanged.push(id);
          version = again.value.trashVersion ?? 0;
        } else {
          version = back.value.version;
          if (back.value.filename !== item.filename)
            outcome.renamed.push({ id, from: item.filename, to: back.value.filename });
        }
      } else outcome.unchanged.push(id);
      outcome.ids.push(id);
      outcome.trashVersions[id] = version;
      const copied = await rt.copies.settle(item);
      if (isErr(copied)) rt.uploads.noteFailure(outcome, "copyFailed", id, copied.error);
    }
    return outcome.ids.length === 0 && firstError !== null ? err(firstError) : ok(outcome);
  };

  const listTrash: Media["listTrash"] = async (options = {}) => {
    const key = rt.rows.localeKey(options.locale);
    if (isErr(key)) return key;
    const filter: Record<string, unknown> = { status: { in: [TRASHED, REMOVING] } };
    const query = options.q?.trim() || undefined;
    if (query !== undefined && options.texts !== true) filter.filename = { like: `%${query}%` };
    const scanned = await rt.rows.itemsMatching(filter);
    if (isErr(scanned)) return scanned;
    const matched = scanned.value
      .filter((row) => query === undefined || searchMatches(row, query, options.texts === true))
      .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0));
    const offset = options.offset ?? 0;
    const sliced = options.limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + options.limit);
    const items = sliced.map((row): TrashedItem => {
      const item = rt.rows.resolveWith(row, key.value);
      const trashedAt = item.trashedAt ?? item.updatedAt;
      return {
        ...item,
        trashedAt,
        expiresAt: trashedAt + retentionMs,
        ...(item.status === REMOVING ? { deleteStarted: true } : {}),
      };
    });
    return ok({ items, total: matched.length });
  };

  const trashIds: Media["trashIds"] = async (options = {}) => {
    const trashed = {
      status: TRASHED,
      ...(options.expired === true ? { trashedAt: { lte: now() - retentionMs } } : {}),
    };
    const ids = new Set<string>();
    for (const filter of [trashed, { status: REMOVING }]) {
      const walked = await rt.rows.eachItem(filter, async (item) => {
        ids.add(item.id);
        return ok();
      });
      if (isErr(walked)) return walked;
    }
    return ok([...ids]);
  };

  const selectTrash: Media["selectTrash"] = async (ids) => {
    const outcome: TrashOutcome = { ids: [], skipped: [] };
    for (const id of new Set(ids)) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) return found;
      if (found.value?.status === TRASHED || found.value?.status === REMOVING) outcome.ids.push(id);
      else
        outcome.skipped.push({
          id,
          reason: found.value !== null && isReady(found.value) ? "not_trashed" : "not_found",
        });
    }
    return ok(outcome);
  };

  const purgeOne = async (id: string, outcome: PurgeOutcome): Promise<Result<void, MediaError>> => {
    const deleted = await rt.holds.deleteItem(id, { only: [TRASHED, REMOVING] });
    if (isErr(deleted)) return deleted;
    if (!deleted.value) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) return found;
      outcome.skipped.push({
        id,
        reason: found.value !== null && isReady(found.value) ? "not_trashed" : "not_found",
      });
      return ok();
    }
    outcome.ids.push(id);
    return ok();
  };

  const purge: Media["purge"] = async (ids) => {
    const outcome: PurgeOutcome = { ids: [], skipped: [] };
    const refusals = new Map<string, MediaError>();
    const items = createEntryLoop<string, MediaError>({ writes, failed: async () => ok() });
    const untried = [...new Set(ids)];
    let stopped: MediaError | null = null;
    for (let id = untried.shift(); id !== undefined; id = untried.shift()) {
      const current = id;
      const handled = await items.handle(current, async () => {
        const purged = await purgeOne(current, outcome);
        if (!isErr(purged)) return purged;
        refusals.set(current, purged.error);
        return heldByOthers(purged.error) ? ok() : purged;
      });
      if (!isErr(handled)) continue;
      stopped = handled.error;
      break;
    }
    const failed: PurgeFailure[] = [];
    for (const [id, error] of refusals) {
      if (beingDeleted(error)) {
        failed.push({ id, message: error.message, reason: "delete-in-progress" });
        logger.info(`media/default: this call did not delete ${id}, because another call is deleting it`, {
          id,
          ...errorData(error),
        });
        continue;
      }
      failed.push({ id, message: error.message, reason: "delete-failed" });
      logger.error(`media/default: could not delete ${id}: ${error.message}`, { id, ...errorData(error) });
    }
    if (stopped !== null)
      for (const id of untried)
        failed.push({
          id,
          message: `not tried, because the store refused another item: ${stopped.message}`,
          reason: "not-tried",
        });
    if (failed.length > 0) outcome.failed = failed;
    const first = stopped ?? [...refusals.values()][0];
    return outcome.ids.length === 0 && first !== undefined
      ? err({ ...first, details: { ...first.details, failed, skipped: outcome.skipped } })
      : ok(outcome);
  };

  const removeTrashed: Media["removeTrashed"] = async (id) => {
    const outcome: PurgeOutcome = { ids: [], skipped: [] };
    const purged = await purgeOne(id, outcome);
    if (isErr(purged)) return purged;
    if (outcome.skipped[0]?.reason !== "not_trashed") return ok();
    return err(
      failure("CONFLICT", `media/${id} is not in the trash, as after somebody restored it, so it was not deleted`, {
        details: { reason: "not-trashed" satisfies MediaReason },
        hint: "move the item to the trash first, or leave it in the library",
      }),
    );
  };

  return { trash, trashFolder, restore, listTrash, trashIds, selectTrash, purge, removeTrashed };
}
