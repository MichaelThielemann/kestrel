import { stat, utimes, writeFile } from "node:fs/promises";
import { dirname, relative, resolve as resolvePath, sep } from "node:path";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createEntryLoop } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import { createDirectory } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type { Media, MediaError, MediaItem, MetadataStatus, StripStoredOutcome } from "./types.ts";
import {
  COLLECTION,
  LEGACY_KEYS,
  PUBLIC_COPY_HINT,
  READY,
  SCAN_PAGE,
  STRIP_STORED_PAGE,
  STRIPPABLE_TYPES,
  UNSTRIPPABLE_TYPES,
} from "./constants.ts";
import { exportTargetPath, isReady } from "./helpers.ts";
import { canonicalIdOf, publicTreeOf, publishedFileOf } from "./publicNames.ts";

export function createMaintenance(rt: Runtime) {
  const { config, blobs, db, logger, now, fallbackLocale, writes } = rt.env;
  const { sanitizedRuns } = rt.state;

  const stripStored: Media["stripStored"] = async (options = {}) => {
    if (config.stripImageMetadata === false)
      return err(
        failure("CONFLICT", "media/default: stripImageMetadata is off, so media.stripStored has nothing to apply", {
          details: { reason: "strip-disabled" },
          hint: "set stripImageMetadata to true first",
        }),
      );
    const outcome: StripStoredOutcome = {
      ids: [],
      unchanged: [],
      failed: [],
      counts: { scanned: 0, changed: 0, unchanged: 0, failed: 0 },
      pending: 0,
      next: null,
    };
    let cursor = options.after ?? null;
    let remaining = options.limit ?? STRIP_STORED_PAGE;
    while (remaining > 0) {
      const size = Math.min(SCAN_PAGE, remaining);
      const where: Filter = { ...READY, contentType: { in: [...STRIPPABLE_TYPES] } };
      if (cursor !== null) where.id = { gt: cursor };
      const page = await db.findMany<Document>(COLLECTION, where, { sort: { id: "asc" }, limit: size });
      if (isErr(page)) return page;
      for (const row of page.value.items) {
        const item = rt.rows.resolveWith(row, fallbackLocale);
        cursor = item.id;
        outcome.counts.scanned += 1;
        const stripped = await rt.uploads.stripOne(item);
        if (isErr(stripped)) {
          if (stripped.error.code === "UNSUPPORTED") {
            const marked = await rt.rows.updateUnclaimed(
              { id: item.id, ...READY, key: item.key },
              { metadataState: "uncleanable" },
            );
            if (isErr(marked)) return marked;
          }
          const why = stripped.error.details?.reason;
          outcome.failed.push({
            id: item.id,
            message: stripped.error.message,
            reason: why === "missing" || why === "unreadable" ? why : "unknown",
          });
          outcome.counts.failed += 1;
          logWarn(logger, `media/default: could not remove the metadata of ${item.id}: ${stripped.error.message}`, {
            id: item.id,
            ...errorData(stripped.error),
          });
        } else if (stripped.value.changed) {
          outcome.ids.push(item.id);
          outcome.counts.changed += 1;
          if (stripped.value.copyError !== null) {
            (outcome.copyFailed ??= []).push({
              id: item.id,
              message: stripped.value.copyError.message,
              reason: "copy-write",
            });
            logger.error(
              `media/default: could not write the public copy of ${item.id} after its metadata was removed: ${stripped.value.copyError.message}`,
              { id: item.id, ...errorData(stripped.value.copyError) },
            );
          }
        } else {
          outcome.unchanged.push(item.id);
          outcome.counts.unchanged += 1;
        }
      }
      remaining -= page.value.items.length;
      if (page.value.items.length < size) break;
      if (remaining === 0) outcome.next = cursor;
    }
    const left = await rt.rows.countPending();
    if (isErr(left)) return left;
    outcome.pending = left.value;
    return ok(outcome);
  };

  const metadataStatus: Media["metadataStatus"] = async () => {
    if (config.stripImageMetadata === false) return ok({ pending: 0, uncleanable: [] });
    const pending = await rt.rows.countPending();
    if (isErr(pending)) return pending;
    const uncleanable: MetadataStatus["uncleanable"] = [];
    const collect = async (item: MediaItem): Promise<Result<void, MediaError>> => {
      uncleanable.push({ id: item.id, filename: item.filename, contentType: item.contentType });
      return ok();
    };
    for (const filter of [{ ...READY, metadataState: "uncleanable" }, rt.rows.unmarked(UNSTRIPPABLE_TYPES)]) {
      const walked = await rt.rows.eachItem(filter, collect);
      if (isErr(walked)) return walked;
    }
    return ok({ pending: pending.value, uncleanable });
  };

  const removeOrphans = async (keys: readonly string[]): Promise<{ deleted: number; failure: MediaError | null }> => {
    const refused: string[] = [];
    let cause: MediaError | null = null;
    let tried = 0;
    const files = createEntryLoop<string, MediaError>({ writes, failed: async () => ok() });
    for (const key of keys) {
      tried += 1;
      const handled = await files.handle(key, async () => {
        const removed = await blobs.remove(key);
        if (!isErr(removed)) return removed;
        logger.error("media/default: could not delete a file without a media item", {
          key,
          ...errorData(removed.error),
        });
        refused.push(key);
        cause ??= removed.error;
        return removed;
      });
      if (!isErr(handled)) continue;
      cause = handled.error;
      break;
    }
    const deleted = tried - refused.length;
    if (cause === null) return { deleted, failure: null };
    const untried = keys.length - tried;
    const message = `media/default: ${refused.length} of ${keys.length} files without a media item could not be deleted${untried === 0 ? "" : `, and ${untried} were not tried`}: ${cause.message}`;
    return { deleted, failure: failure("TRANSIENT", message, { cause, details: { keys: refused, untried } }) };
  };

  const reconcile: Media["reconcile"] = async (options = {}) => {
    const storedIds = new Set<string>();
    const rowsWithoutBlob: string[] = [];
    const recorded = new Set<string>();
    const legacyWalked = await rt.rows.eachRow<Document>(LEGACY_KEYS, {}, async (row) => {
      if (typeof row.key === "string") recorded.add(row.key);
      return ok();
    });
    if (isErr(legacyWalked)) return legacyWalked;
    const listed = await blobs.list(config.prefix);
    if (isErr(listed)) return listed;
    const present = new Map<string, string>();
    const legacyKeys: string[] = [];
    for (const info of listed.value) {
      if (recorded.has(info.key)) {
        legacyKeys.push(info.key);
        continue;
      }
      const id = canonicalIdOf(info.key, config.prefix);
      if (id !== null) present.set(info.key, id);
    }
    const walked = await rt.rows.eachItem({}, async (item) => {
      storedIds.add(item.id);
      if (!present.has(item.key)) rowsWithoutBlob.push(item.key);
      return ok();
    });
    if (isErr(walked)) return walked;
    const blobsWithoutRow = [...present]
      .filter(([, id]) => !storedIds.has(id))
      .map(([key]) => key)
      .sort();
    const dropped = options.delete === true ? await removeOrphans(blobsWithoutRow) : { deleted: 0, failure: null };
    if (blobsWithoutRow.length > 0 || rowsWithoutBlob.length > 0) {
      logger.info("media/default: blobstore and media_items disagree", {
        blobsWithoutRow: blobsWithoutRow.length,
        rowsWithoutBlob: rowsWithoutBlob.length,
        deleted: dropped.deleted,
      });
    }
    if (dropped.failure !== null) return err(dropped.failure);
    return ok({ blobsWithoutRow, rowsWithoutBlob: rowsWithoutBlob.sort(), legacyKeys: legacyKeys.sort() });
  };

  const syncPublic: Media["syncPublic"] = async () => {
    if (config.publicCopy === undefined) return ok({ written: 0, removed: 0, missing: 0 });
    const tree = publicTreeOf(config);
    const listed = await blobs.list(tree);
    if (isErr(listed)) return listed;
    const depth1 = new Map<string, { id: string; size: number }>();
    for (const info of listed.value) {
      const rest = info.key.slice(tree.length);
      const slash = rest.indexOf("/");
      if (slash === -1) continue;
      if (rest.slice(slash + 1).includes("/")) continue;
      depth1.set(info.key, { id: rest.slice(0, slash), size: info.size });
    }
    let written = 0;
    let removed = 0;
    let missing = 0;
    const refused = new Set<string>();
    const files = createEntryLoop<string, MediaError>({
      writes,
      failed: async (id, error) => {
        logger.error(`media/default: could not bring the public copy of ${id} up to date`, { id, ...errorData(error) });
        refused.add(id);
        return ok();
      },
    });
    const protect = new Set<string>();
    const expected = new Set<string>();
    const removeCopyIfListed = async (key: string): Promise<Result<void, MediaError>> => {
      if (depth1.delete(key)) removed += 1;
      return blobs.remove(key);
    };
    const processed = await rt.rows.eachItem({}, (visited) =>
      files.handle(visited.id, async () => {
        let item = visited;
        let status = item.status;
        if (status === "uploading") {
          if (now() - item.updatedAt < config.uploadStaleAfterMs) {
            protect.add(item.id);
            return ok();
          }
          const marked = await db.updateMany<MediaItem>(
            COLLECTION,
            { id: item.id, status: "uploading" },
            { status: "failed", updatedAt: now() },
          );
          if (isErr(marked)) return marked;
          if (marked.value === 1) status = "failed";
          else {
            const current = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
            if (isErr(current)) return current;
            if (current.value === null) return ok();
            item = current.value;
            status = item.status;
          }
        }
        if (status === "removing") {
          const finished = await rt.removal.removeItem(item.id);
          if (isErr(finished)) return finished;
          if (depth1.delete(rt.locations.copyKey(item.id, publishedFileOf(item).name))) removed += 1;
          return ok();
        }
        if (status === "failed") {
          const droppedCopy = await removeCopyIfListed(rt.locations.copyKey(item.id, publishedFileOf(item).name));
          if (isErr(droppedCopy)) return droppedCopy;
          const droppedBlob = await blobs.remove(item.key);
          if (isErr(droppedBlob)) return droppedBlob;
          return ok();
        }
        if (!isReady({ status })) return ok();
        const key = rt.locations.copyKey(item.id, publishedFileOf(item).name);
        expected.add(key);
        if (rt.rows.claimed(item)) {
          protect.add(item.id);
          return ok();
        }
        const entry = depth1.get(key);
        if (entry !== undefined && entry.size === item.size) return ok();
        const original = await blobs.get(item.key);
        if (isErr(original)) return original;
        if (original.value === null) {
          const still = await rt.rows.readyRow(item.id);
          if (isErr(still)) return still;
          if (still.value === null) {
            expected.delete(key);
            return ok();
          }
          missing += 1;
          logger.error(
            `media/default: the original of ${item.id} is missing at ${item.key}, so its public copy was not written`,
            { id: item.id, key: item.key, hint: PUBLIC_COPY_HINT },
          );
          return ok();
        }
        const put = await blobs.put(key, original.value, { contentType: rt.locations.publishedTypeOf(item) });
        if (isErr(put)) return put;
        const reread = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
        if (isErr(reread)) return reread;
        if (reread.value === null || !isReady(reread.value)) {
          const undone = await blobs.remove(key);
          if (isErr(undone)) return undone;
          expected.delete(key);
          return ok();
        }
        written += 1;
        return ok();
      }),
    );
    if (isErr(processed)) return processed;
    for (const [key, { id }] of depth1) {
      if (protect.has(id) || expected.has(key)) continue;
      const owned = async (): Promise<Result<boolean, MediaError>> => {
        const row = await rt.rows.readyRow(id);
        if (isErr(row)) return row;
        return ok(row.value !== null && rt.locations.copyKey(id, publishedFileOf(row.value).name) === key);
      };
      const cleared = await files.handle(id, async () => {
        const current = await owned();
        if (isErr(current)) return current;
        if (current.value) return ok();
        const dropped = await blobs.remove(key);
        if (isErr(dropped)) return dropped;
        const after = await owned();
        if (isErr(after)) return after;
        if (after.value) return rt.removal.writeCopy(id);
        removed += 1;
        return ok();
      });
      if (isErr(cleared)) return cleared;
    }
    const ended = await files.end();
    if (isErr(ended)) return ended;
    return ok({ written, removed, missing: missing + refused.size });
  };

  const publicCopyEnabled: Media["publicCopyEnabled"] = () => {
    return config.publicCopy !== undefined;
  };

  const sanitizesSvg: Media["sanitizesSvg"] = (runId) => {
    return sanitizedRuns.has(runId);
  };

  const exportTo: Media["exportTo"] = async (dir) => {
    const base = resolvePath(dir);
    const used = new Set<string>();
    let written = 0;
    let skipped = 0;
    let missing = 0;
    let conflicts = 0;
    const found: Array<Pick<MediaItem, "id" | "createdAt">> = [];
    const walked = await rt.rows.eachItem({ ...READY }, async ({ id, createdAt }) => {
      found.push({ id, createdAt });
      return ok();
    });
    if (isErr(walked)) return walked;
    const ids = found.sort((a, b) => a.createdAt - b.createdAt).map(({ id }) => id);
    for (let at = 0; at < ids.length; at += SCAN_PAGE) {
      const page = await db.findMany<MediaItem>(
        COLLECTION,
        { id: { in: ids.slice(at, at + SCAN_PAGE) }, ...READY },
        { sort: { createdAt: "asc", id: "asc" } },
      );
      if (isErr(page)) return page;
      for (const item of page.value.items) {
        const { path: target, conflict } = exportTargetPath(base, item.folder, item.filename, used);
        if (conflict) conflicts += 1;
        const rel = relative(base, target);
        if (rel.startsWith(`..${sep}`) || rel === ".." || rel === "")
          throw new Error(`media/default: export target ${target} escapes ${base}`);
        const existing = await stat(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (existing && existing.size === item.size && existing.mtimeMs >= item.updatedAt) {
          skipped += 1;
          continue;
        }
        const blob = await blobs.get(item.key);
        if (isErr(blob)) return blob;
        if (blob.value === null) {
          missing += 1;
          continue;
        }
        await createDirectory(dirname(target));
        await writeFile(target, blob.value);
        const updated = new Date(item.updatedAt);
        await utimes(target, updated, updated);
        written += 1;
      }
    }
    return ok({ written, skipped, missing, conflicts });
  };

  return { stripStored, metadataStatus, reconcile, syncPublic, publicCopyEnabled, sanitizesSvg, exportTo };
}
