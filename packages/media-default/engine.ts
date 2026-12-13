import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, relative, resolve as resolvePath, sep } from "node:path";
import { mediaTypeAllowed } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import { COLLECTION, LEGACY_KEYS, NAMING_STEPS, READY, REMOVING, SCAN_PAGE, STRIP_STORED_PAGE, STRIPPABLE_TYPES, SVG, UNSTRIPPABLE_TYPES } from "./constants.ts";
import type { Media, MediaError, MediaItem, MetadataStatus, StripStoredOutcome } from "./types.ts";
import { exportTargetPath, isNamingStep, isReady, isUploadStep, unsanitisedUpload } from "./helpers.ts";
import { canonicalIdOf, isCanonicalKey, publicTreeOf, publishedFileOf } from "./names.ts";

export function createEngine(rt: Runtime) {
  const { config, blobs, db, logger, now, fallbackLocale } = rt.env;
  const { sanitizedRuns } = rt.state;

  async function startup(): Promise<void> {
    if (config.publicCopy !== undefined) {
      const tree = publicTreeOf(config);
      if (tree.startsWith(config.prefix) || config.prefix.startsWith(tree)) {
        throw new Error(`media/default: publicCopy tree "${tree}" and prefix "${config.prefix}" overlap – the public copies must not share a prefix with the stored files`);
      }
    }
    let layoutViolations = 0;
    let firstViolation: { id: string; key: string } | undefined;
    const layoutChecked = await rt.rows.eachItem({}, async (item) => {
      if (!isCanonicalKey(item.key, item.id, config.prefix)) {
        layoutViolations += 1;
        firstViolation ??= { id: item.id, key: item.key };
      }
      return ok();
    });
    if (isErr(layoutChecked)) throw new Error(`media/default: could not check the stored key layout: ${layoutChecked.error.message}`);
    if (layoutViolations > 0) {
      throw new Error(`media/default: ${layoutViolations} stored item(s) use a blob key other than "${config.prefix}<id>/<name>" (first: ${firstViolation!.id} at "${firstViolation!.key}") – this version reads no other layout; convert them with the storage migration media-default:id-key-layout: run \`kestrel upgrade migrate --db <file> --blobs-dir <dir>\` on a copy of the data, or let \`kestrel update\` run it`);
    }
    const interrupted: string[] = [];
    const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
    try {
      const listed = await rt.rows.eachItem({ status: REMOVING }, async (item) => {
        interrupted.push(item.id);
        return ok();
      });
      if (isErr(listed)) logger.error("media/default: could not list the interrupted deletes at start", { error: listed.error.message });
    } catch (cause) {
      logger.error("media/default: could not list the interrupted deletes at start", { error: causeText(cause) });
    }
    for (const id of interrupted) {
      try {
        const finished = await rt.removal.removeItem(id);
        if (isErr(finished)) logger.error("media/default: could not finish an interrupted delete at start", { id, error: finished.error.message });
      } catch (cause) {
        logger.error("media/default: could not finish an interrupted delete at start", { id, error: causeText(cause) });
      }
    }
  }

  const stripStored: Media["stripStored"] = async (options = {}) => {
    if (config.stripImageMetadata === false) return err(failure("CONFLICT", "media/default: stripImageMetadata is off, so media.stripStored has nothing to apply – set it to true first"));
    const outcome: StripStoredOutcome = { ids: [], unchanged: [], failed: [], counts: { scanned: 0, changed: 0, unchanged: 0, failed: 0 }, pending: 0, next: null };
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
            const marked = await db.updateMany<Document>(COLLECTION, { id: item.id, ...READY, key: item.key }, { metadataState: "uncleanable" });
            if (isErr(marked)) return marked;
          }
          outcome.failed.push({ id: item.id, message: stripped.error.message });
          outcome.counts.failed += 1;
          logWarn(logger, `media/default: could not remove the metadata of ${item.id}: ${stripped.error.message}`, { id: item.id });
        } else if (stripped.value.changed) {
          outcome.ids.push(item.id);
          outcome.counts.changed += 1;
          if (stripped.value.copyError !== null) {
            (outcome.copyFailed ??= []).push({ id: item.id, message: stripped.value.copyError.message });
            logger.error(`media/default: could not write the public copy of ${item.id} after its metadata was removed: ${stripped.value.copyError.message}`, { id: item.id });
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
    const blobsWithoutRow = [...present].filter(([, id]) => !storedIds.has(id)).map(([key]) => key).sort();
    if (options.delete === true) {
      for (const key of blobsWithoutRow) {
        const dropped = await blobs.remove(key);
        if (isErr(dropped)) return dropped;
      }
    }
    if (blobsWithoutRow.length > 0 || rowsWithoutBlob.length > 0) {
      logger.info("media/default: blobstore and media_items disagree", { blobsWithoutRow: blobsWithoutRow.length, rowsWithoutBlob: rowsWithoutBlob.length, deleted: options.delete === true ? blobsWithoutRow.length : 0 });
    }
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
    const protect = new Set<string>();
    const expected = new Set<string>();
    const removeCopyIfListed = async (key: string): Promise<Result<void, MediaError>> => {
      if (depth1.delete(key)) removed += 1;
      return blobs.remove(key);
    };
    const processed = await rt.rows.eachItem({}, async (visited) => {
      let item = visited;
      let status = item.status;
      if (status === "uploading") {
        if (now() - item.updatedAt < config.uploadStaleAfterMs) {
          protect.add(item.id);
          return ok();
        }
        const marked = await db.updateMany<MediaItem>(COLLECTION, { id: item.id, status: "uploading" }, { status: "failed", updatedAt: now() });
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
        logger.error(`media/default: blob ${item.key} for ${item.id} is missing, its public copy was not written`, { id: item.id, key: item.key });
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
    });
    if (isErr(processed)) return processed;
    for (const [key, entry] of depth1) {
      if (protect.has(entry.id) || expected.has(key)) continue;
      const current = await rt.rows.readyRow(entry.id);
      if (isErr(current)) return current;
      if (current.value !== null && rt.locations.copyKey(entry.id, publishedFileOf(current.value).name) === key) continue;
      const dropped = await blobs.remove(key);
      if (isErr(dropped)) return dropped;
      const after = await rt.rows.readyRow(entry.id);
      if (isErr(after)) return after;
      if (after.value !== null && rt.locations.copyKey(entry.id, publishedFileOf(after.value).name) === key) {
        const rewritten = await rt.removal.writeCopy(entry.id);
        if (isErr(rewritten)) return rewritten;
        continue;
      }
      removed += 1;
    }
    return ok({ written, removed, missing });
  };

  const publicCopyEnabled: Media["publicCopyEnabled"] = () => {
    return config.publicCopy !== undefined;
  };

  const sanitizesSvg: Media["sanitizesSvg"] = (runId) => {
    return sanitizedRuns.has(runId);
  };

  const attach: Media["attach"] = (kestrel) => {
    const pipelines = kestrel.describe().pipelines;
    const runs = (name: string): boolean => pipelines.some((p) => p.steps.some((s) => s.module === "media/default" && s.name === name));
    const uploading = pipelines.filter((p) => p.steps.some(isUploadStep));
    const sanitizing = new Set(pipelines.filter((p) => p.steps.some(isNamingStep) && unsanitisedUpload(p, isNamingStep) === null).map((p) => p.name));
    if (config.publicCopy === undefined) {
      const offender = pipelines.find((p) => p.steps.some((s) => s.module === "media/default" && s.name === "media.syncPublic"));
      if (offender) throw new Error(`media/default: pipeline "${offender.name}" runs media.syncPublic, but publicCopy is not set`);
    } else {
      if (!runs("media.serve")) {
        throw new Error(`media/default: publicCopy is set, but no pipeline runs media.serve – the public URL ${config.publicPath}/<id>/<name> must also resolve on this origin`);
      }
      if (mediaTypeAllowed(config.allowedTypes, config.deniedTypes, SVG)) {
        for (const pipeline of uploading) {
          const gap = unsanitisedUpload(pipeline);
          if (gap !== null) throw new Error(`media/default: publicCopy is set and SVG uploads are allowed, but pipeline "${pipeline.name}" ${gap} – an unsanitised SVG would be published; run sanitize.svg before media.upload or deny image/svg+xml`);
        }
      }
    }
    return kestrel.observe({
      stepStart(event) {
        if (NAMING_STEPS.has(event.step) && sanitizing.has(event.pipeline)) sanitizedRuns.add(event.runId);
      },
      stepEnd(event) {
        if (NAMING_STEPS.has(event.step)) sanitizedRuns.delete(event.runId);
      },
    });
  };

  const exportTo: Media["exportTo"] = async (dir) => {
    const base = resolvePath(dir);
    const used = new Set<string>();
    let written = 0;
    let skipped = 0;
    let missing = 0;
    let conflicts = 0;
    for (let offset = 0; ; offset += 500) {
      const page = await db.findMany<MediaItem>(COLLECTION, { ...READY }, { sort: { createdAt: "asc", id: "asc" }, limit: 500, offset });
      if (isErr(page)) return page;
      for (const item of page.value.items) {
        const { path: target, conflict } = exportTargetPath(base, item.folder, item.filename, used);
        if (conflict) conflicts += 1;
        const rel = relative(base, target);
        if (rel.startsWith(`..${sep}`) || rel === ".." || rel === "") throw new Error(`media/default: export target ${target} escapes ${base}`);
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
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, blob.value);
        const updated = new Date(item.updatedAt);
        await utimes(target, updated, updated);
        written += 1;
      }
      if (page.value.items.length < 500) break;
    }
    return ok({ written, skipped, missing, conflicts });
  };

  const api: Media = { upload: rt.uploads.upload, uploadWithId: rt.uploads.uploadWithId, planImport: rt.uploads.planImport, get: rt.reads.get, list: rt.reads.list, byIds: rt.reads.byIds, folders: rt.editing.folders, update: rt.editing.update, read: rt.reads.read, serveFile: rt.reads.serveFile, file: rt.reads.file, files: rt.reads.files, load: rt.reads.load, scan: rt.reads.scan, count: rt.reads.count, remove: rt.removal.removeItem, createFolder: rt.editing.createFolder, renameFolder: rt.editing.renameFolder, folderItems: rt.editing.folderItems, removeFolder: rt.editing.removeFolder, trash: rt.trash.trash, trashFolder: rt.trash.trashFolder, restore: rt.trash.restore, listTrash: rt.trash.listTrash, trashIds: rt.trash.trashIds, selectTrash: rt.trash.selectTrash, purge: rt.trash.purge, stripStored, metadataStatus, reconcile, syncPublic, toPublicItem: rt.reads.toPublicItem, publicCopyEnabled, anonymousListAllowed: rt.reads.anonymousListAllowed, listLimits: rt.reads.listLimits, sanitizesSvg, attach, exportTo };

  return { startup, api };
}
