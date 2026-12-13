import { createHash, randomUUID } from "node:crypto";
import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, relative, resolve as resolvePath, sep } from "node:path";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { LoadedMediaFile, MediaFile, MediaFilter } from "@michaelthielemann/kestrel-contracts/media";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import { canonicalMediaType, mediaTypeAllowed, mediaTypeEssence, NEUTRAL_TYPE, verifiedMediaType } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Document, Filter, Persistence } from "@michaelthielemann/kestrel-contracts/persistence";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { type Logger, logWarn } from "@michaelthielemann/kestrel/logger";
import { noteRead } from "@michaelthielemann/kestrel/reads";
import type { Config, Media, MediaError, MediaItem, MetadataStatus, MoveFailures, MoveOutcome, PreparedUpload, RestoreOutcome, StripStoredOutcome, Texts, TrashedItem, TrashOutcome, Upload, UploadedFile } from "./types.ts";
import { AVAILABLE, COLLECTION, DAY_MS, DEFAULT_TRASH_RETENTION_DAYS, FOLDERS, IDS_CHUNK, ITEMS_SCHEMA, LEGACY_KEYS, LEGACY_KEYS_SCHEMA, LIVE, MAX_SCAN_LIMIT, MAX_SUFFIX, MEDIA_READ_TYPE, NAMING_STEPS, READY, REMOVING, SCAN_PAGE, STRIP_STORED_PAGE, STRIPPABLE_TYPES, SVG, TEXT_FIELDS, TRASHED, UNSTRIPPABLE_TYPES } from "./constants.ts";
import { checkPlainText, countableByStore, exportTargetPath, isAvailable, isLive, isNamingStep, isReady, isUploadStep, keyFor, matchesMediaKind, mediaFileOf, metadataStateOf, parentsOf, parseProvenance, safeFolder, sortItems, transientOnly, unsanitisedUpload, unstrippableMessage } from "./helpers.ts";
import { imageSize } from "./imageSize.ts";
import { searchMatches } from "./searchTexts.ts";
import { stripImageMetadata } from "./stripMetadata.ts";
import { nextTextOrigins, parseTextOriginPatch, textOriginsIn } from "./textOrigin.ts";
import { canonicalIdOf, copyKeyOf, isCanonicalKey, nameFor, publicTreeOf, publicUrlOf, publishedFileOf, safeName, suffixedName } from "./names.ts";

export { MAX_ORIGIN_CHARS, TEXT_ORIGIN_KINDS, type TextOrigin, type TextOriginKind } from "./textOrigin.ts";
export { suffixedName, safeName, nameFor, publishedFileOf, urlNameOf, canonicalIdOf, publicTreeOf, publicUrlOf } from "./names.ts";

export { COLLECTION, FOLDERS, LEGACY_KEYS, ITEMS_SCHEMA, LEGACY_KEYS_SCHEMA, STRIPPABLE_TYPES, UNSTRIPPABLE_TYPES, TEXT_FIELDS, SORTABLE, MEDIA_KINDS } from "./constants.ts";
export { matchesMediaKind, sortItems, keyFor, parseProvenance, checkPlainText, safeFolder } from "./helpers.ts";
export type { MediaCode, MediaError, Origin, Provenance, Texts, MediaStatus, MediaItem, MetadataState, MetadataStatus, PublicMediaItem, TextField, TextOrigins, TextPatch, PublicCopyConfig, Config, TrashSkipReason, TrashOutcome, MoveFailure, MoveFailures, MoveOutcome, RestoreOutcome, TrashedItem, TrashListOptions, SortField, MediaKind, ListOptions, Reconciliation, PublicSync, StripStoredOutcome, Upload, Media } from "./types.ts";

export async function createMediaDefault(config: Config, blobs: Blobstore, db: Persistence, logger: Logger, now: () => number = Date.now): Promise<Media> {
  const items = await db.ensureCollection(COLLECTION, ITEMS_SCHEMA);
  if (isErr(items)) throw new Error(`media/default: cannot prepare collection "${COLLECTION}": ${items.error.message}`);
  const folders = await db.ensureCollection(FOLDERS, { path: "string", createdAt: "number" });
  if (isErr(folders)) throw new Error(`media/default: cannot prepare collection "${FOLDERS}": ${folders.error.message}`);
  const legacy = await db.ensureCollection(LEGACY_KEYS, LEGACY_KEYS_SCHEMA);
  if (isErr(legacy)) throw new Error(`media/default: cannot prepare collection "${LEGACY_KEYS}": ${legacy.error.message}`);
  const backfilled = await db.updateMany(COLLECTION, { status: { eq: null } }, { status: "ready" });
  if (isErr(backfilled)) throw new Error(`media/default: cannot backfill the status of "${COLLECTION}": ${backfilled.error.message}`);

  const idKey = (id: string, name: string): string => `${config.prefix}${id}/${name}`;
  const sanitizedRuns = new Set<string>();
  const copyKey = (id: string, name: string): string => copyKeyOf(config, id, name);
  const publishedTypeOf = (item: Pick<MediaItem, "id" | "key" | "contentType"> & { svgSanitized?: boolean | null }): string => {
    if (item.svgSanitized !== true && mediaTypeEssence(item.contentType) === SVG) logWarn(logger, `media/default: SVG ${item.id} did not pass sanitize.svg before it was stored, so its public copy is written as ${NEUTRAL_TYPE}`, { id: item.id });
    return publishedFileOf(item).contentType;
  };
  const locationTaken = async (location: string, exceptId?: string): Promise<Result<boolean, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null || row.value.id === exceptId) return ok(false);
    if (row.value.status !== REMOVING) return ok(true);
    const finished = await removeItem(row.value.id);
    return isErr(finished) ? finished : ok(false);
  };
  const locationConflict = (location: string): MediaError => failure("CONFLICT", `media/default: ${location} already exists`, { details: { collection: COLLECTION, field: "location" } });
  const assertFreeLocation = async (location: string, exceptId?: string): Promise<Result<void, MediaError>> => {
    const taken = await locationTaken(location, exceptId);
    if (isErr(taken)) return taken;
    return taken.value ? err(locationConflict(location)) : ok();
  };
  const existingFor = async (location: string, checksums: string[], sent: string): Promise<Result<MediaItem | null, MediaError>> => {
    const row = await db.findOne<Document>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null) return ok(null);
    const item = resolveWith(row.value, fallbackLocale);
    return isReady(item) && ((item.checksum !== null && checksums.includes(item.checksum)) || item.sourceChecksum === sent) ? ok(item) : err(locationConflict(location));
  };
  const releaseFailed = async (location: string): Promise<Result<void, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null) return ok();
    const item = row.value;
    if (item.status === REMOVING) return removeItem(item.id);
    if (item.status === "uploading") {
      if (now() - item.updatedAt < config.uploadStaleAfterMs) return ok();
      const abandoned = await db.updateMany<MediaItem>(COLLECTION, { id: item.id, status: "uploading" }, { status: "failed", updatedAt: now() });
      if (isErr(abandoned)) return abandoned;
      if (abandoned.value === 0) return ok();
    } else if (item.status !== "failed") return ok();
    if (config.publicCopy !== undefined) {
      const droppedCopy = await blobs.remove(copyKey(item.id, publishedFileOf(item).name));
      if (isErr(droppedCopy)) return droppedCopy;
    }
    const droppedBlob = await blobs.remove(item.key);
    if (isErr(droppedBlob)) return droppedBlob;
    return db.deleteOne(COLLECTION, item.id);
  };
  const ensureFolder = async (path: string): Promise<Result<void, MediaError>> => {
    if (path === "") return ok();
    const existing = await db.findOne(FOLDERS, { path });
    if (isErr(existing)) return existing;
    if (existing.value !== null) return ok();
    const created = await db.createOne(FOLDERS, { path, createdAt: now() });
    return isErr(created) ? created : ok();
  };
  const eachRow = async <T extends Document>(collection: string, filter: Record<string, unknown>, fn: (item: T) => Promise<Result<void, MediaError>>): Promise<Result<number, MediaError>> => {
    let n = 0;
    const walked = await eachPage<T, MediaError>(db, collection, { filter, pageSize: 500 }, async (items) => {
      for (const item of items) {
        const applied = await fn(item);
        if (isErr(applied)) return applied;
        n += 1;
      }
      return ok(undefined);
    });
    return isErr(walked) ? walked : ok(n);
  };
  const eachItem = (filter: Record<string, unknown>, fn: (item: MediaItem) => Promise<Result<void, MediaError>>): Promise<Result<number, MediaError>> => eachRow<MediaItem>(COLLECTION, filter, fn);
  const unmarked = (types: readonly string[]): Filter => ({ ...READY, metadataState: { eq: null }, contentType: { in: [...types] } });
  const countPending = async (): Promise<Result<number, MediaError>> => {
    const marked = await db.count(COLLECTION, { ...READY, metadataState: "pending" });
    if (isErr(marked)) return marked;
    const unlooked = await db.count(COLLECTION, unmarked(STRIPPABLE_TYPES));
    return isErr(unlooked) ? unlooked : ok(marked.value + unlooked.value);
  };
  const eachInSubtree = async <T extends Document>(collection: string, field: string, path: string, fn: (item: T) => Promise<Result<void, MediaError>>): Promise<Result<number, MediaError>> => {
    const prefix = `${path}/`;
    let n = 0;
    for (let offset = 0; ; offset += 500) {
      const page = await db.findMany<T>(collection, { [field]: { gte: prefix } }, { sort: { [field]: "asc" }, limit: 500, offset });
      if (isErr(page)) return page;
      for (const item of page.value.items) {
        const value = (item as Record<string, unknown>)[field];
        if (typeof value !== "string" || !value.startsWith(prefix)) return ok(n);
        const applied = await fn(item);
        if (isErr(applied)) return applied;
        n += 1;
      }
      if (page.value.items.length < 500) break;
    }
    return ok(n);
  };
  const recursiveFolderItems = async (path: string): Promise<Result<MediaItem[], MediaError>> => {
    const boundary = `${path}0`;
    const descendant = `${path}/`;
    const out: MediaItem[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = await db.findMany<MediaItem>(COLLECTION, { folder: { gte: path }, ...READY }, { sort: { folder: "asc" }, limit: 500, offset });
      if (isErr(page)) return page;
      for (const item of page.value.items) {
        if (item.folder >= boundary) return ok(out);
        if (item.folder === path || item.folder.startsWith(descendant)) out.push(item);
      }
      if (page.value.items.length < 500) break;
    }
    return ok(out);
  };
  const scanAll = async (filter: Record<string, unknown>, sort: Record<string, "asc" | "desc">): Promise<Result<Document[], MediaError>> => {
    const out: Document[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = await db.findMany<Document>(COLLECTION, filter, { sort, limit: 500, offset });
      if (isErr(page)) return page;
      out.push(...page.value.items);
      if (page.value.items.length < 500) break;
    }
    return ok(out);
  };
  const subtreeItems = async (path: string): Promise<Result<MediaItem[], MediaError>> => {
    const out: MediaItem[] = [];
    const direct = await eachItem({ folder: path }, async (i) => {
      out.push(i);
      return ok();
    });
    if (isErr(direct)) return direct;
    const nested = await eachInSubtree<MediaItem>(COLLECTION, "folder", path, async (i) => {
      out.push(i);
      return ok();
    });
    if (isErr(nested)) return nested;
    return ok(out);
  };
  const folderExists = async (path: string): Promise<Result<boolean, MediaError>> => {
    const row = await db.findOne(FOLDERS, { path });
    if (isErr(row)) return row;
    if (row.value !== null) return ok(true);
    const direct = await db.count(COLLECTION, { folder: path, ...LIVE });
    if (isErr(direct)) return direct;
    if (direct.value > 0) return ok(true);
    let found = false;
    const nestedItems = await eachInSubtree<MediaItem>(COLLECTION, "folder", path, async (item) => {
      if (isLive(item)) found = true;
      return ok();
    });
    if (isErr(nestedItems)) return nestedItems;
    if (found) return ok(true);
    const nestedFolders = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", path, async () => {
      found = true;
      return ok();
    });
    if (isErr(nestedFolders)) return nestedFolders;
    return ok(found);
  };

  const fallbackLocale = config.defaultLocale ?? config.locales[0] ?? "";
  const localeKey = (locale: string | undefined): Result<string, MediaError> => {
    if (locale === undefined) return ok(fallbackLocale);
    if (config.locales.length > 0 && !config.locales.includes(locale)) return err(failure("VALIDATION", `media/default: unknown locale "${locale}"`));
    return ok(locale);
  };
  const resolveWith = (row: Record<string, unknown>, key: string): MediaItem => {
    const item: Record<string, unknown> = { ...row, provenance: row.provenance ?? { origin: "unknown" }, updatedAt: row.updatedAt ?? row.createdAt, width: row.width ?? null, height: row.height ?? null, checksum: row.checksum ?? null, sourceChecksum: row.sourceChecksum ?? null, svgSanitized: row.svgSanitized === true, trashedAt: row.trashedAt ?? null, trashVersion: row.trashVersion ?? null, textOrigin: textOriginsIn(row, TEXT_FIELDS, key) };
    for (const field of TEXT_FIELDS) {
      const texts = boundaryCast<Texts | null | undefined>(row[field], "host");
      item[field] = texts?.[key] ?? null;
    }
    return boundaryCast<MediaItem>(item, "host");
  };
  const rowIf = async (id: string, accept: (row: MediaItem) => boolean): Promise<Result<MediaItem | null, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { id });
    if (isErr(row)) return row;
    return ok(row.value !== null && accept(row.value) ? row.value : null);
  };
  const readyRow = (id: string): Promise<Result<MediaItem | null, MediaError>> => rowIf(id, isReady);
  const availableRow = (id: string): Promise<Result<MediaItem | null, MediaError>> => rowIf(id, isAvailable);
  const withBytes = async <T extends MediaItem>(item: T, throwWhenLost: boolean): Promise<Result<{ item: T; data: Uint8Array } | null, MediaError>> => {
    const blob = await blobs.get(item.key);
    if (isErr(blob)) return blob;
    if (blob.value !== null) return ok({ item, data: blob.value });
    const again = await availableRow(item.id);
    if (isErr(again)) return again;
    if (again.value === null) return ok(null);
    if (throwWhenLost) throw new Error(`media/default: blob ${item.key} for ${item.id} is missing`);
    logger.error(`media/default: the stored bytes of ready item ${item.id} are missing`, { id: item.id, key: item.key });
    return ok(null);
  };
  const scanReady = async (filter: MediaFilter, after: string | null, limit: number): Promise<Result<{ items: MediaFile[]; next: string | null }, MediaError>> => {
    const types = filter.types ?? ["*"];
    const excluded = filter.excludeTypes ?? [];
    if (types.length === 0) return ok({ items: [], next: null });
    const base: Filter = filter.createdSince === undefined ? {} : { createdAt: { gte: filter.createdSince } };
    const items: MediaFile[] = [];
    let cursor = after;
    let pageSize = Math.min(SCAN_PAGE, limit);
    for (;;) {
      const page = await db.findMany<MediaItem>(COLLECTION, cursor === null ? base : { ...base, id: { gt: cursor } }, { sort: { id: "asc" }, limit: pageSize });
      if (isErr(page)) return page;
      for (const row of page.value.items) {
        if (!isAvailable(row) || !mediaTypeAllowed(types, excluded, row.contentType)) continue;
        items.push(mediaFileOf(row));
        if (items.length === limit) return ok({ items, next: row.id });
      }
      if (page.value.items.length < pageSize) return ok({ items, next: null });
      cursor = page.value.items[page.value.items.length - 1]!.id;
      pageSize = Math.min(SCAN_PAGE, pageSize * 2);
    }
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
        const droppedCopy = await blobs.remove(copyKey(id, publishedFileOf(item).name));
        if (isErr(droppedCopy)) return droppedCopy;
      }
      const droppedBlob = await blobs.remove(item.key);
      if (isErr(droppedBlob)) return droppedBlob;
      const deleted = await db.deleteOne(COLLECTION, id);
      if (isErr(deleted)) return deleted;
    }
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

  if (config.publicCopy !== undefined) {
    const tree = publicTreeOf(config);
    if (tree.startsWith(config.prefix) || config.prefix.startsWith(tree)) {
      throw new Error(`media/default: publicCopy tree "${tree}" and prefix "${config.prefix}" overlap – the public copies must not share a prefix with the stored files`);
    }
  }
  let layoutViolations = 0;
  let firstViolation: { id: string; key: string } | undefined;
  const layoutChecked = await eachItem({}, async (item) => {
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
    const listed = await eachItem({ status: REMOVING }, async (item) => {
      interrupted.push(item.id);
      return ok();
    });
    if (isErr(listed)) logger.error("media/default: could not list the interrupted deletes at start", { error: listed.error.message });
  } catch (cause) {
    logger.error("media/default: could not list the interrupted deletes at start", { error: causeText(cause) });
  }
  for (const id of interrupted) {
    try {
      const finished = await removeItem(id);
      if (isErr(finished)) logger.error("media/default: could not finish an interrupted delete at start", { id, error: finished.error.message });
    } catch (cause) {
      logger.error("media/default: could not finish an interrupted delete at start", { id, error: causeText(cause) });
    }
  }

  const retentionMs = (config.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS;
  const dropCopy = async (item: MediaItem): Promise<Result<void, MediaError>> => {
    if (config.publicCopy === undefined) return ok();
    return blobs.remove(copyKey(item.id, publishedFileOf(item).name));
  };
  const writeCopy = async (id: string): Promise<Result<void, MediaError>> => {
    if (config.publicCopy === undefined) return ok();
    const row = await readyRow(id);
    if (isErr(row) || row.value === null) return isErr(row) ? row : ok();
    const item = row.value;
    const original = await blobs.get(item.key);
    if (isErr(original)) return original;
    if (original.value === null) {
      logger.error(`media/default: blob ${item.key} for ${item.id} is missing, its public copy was not written`, { id: item.id, key: item.key });
      return ok();
    }
    const key = copyKey(item.id, publishedFileOf(item).name);
    const put = await blobs.put(key, original.value, { contentType: publishedTypeOf(item) });
    if (isErr(put)) return put;
    const still = await readyRow(id);
    if (isErr(still)) return still;
    return still.value === null ? blobs.remove(key) : ok();
  };
  const bringBackInto = async (read: MediaItem): Promise<Result<{ filename: string; version: number } | { changed: MediaItem } | null, MediaError>> => {
    const current = await db.findOne<MediaItem>(COLLECTION, { id: read.id });
    if (isErr(current)) return current;
    if (current.value?.status !== TRASHED) return ok(null);
    const item = current.value;
    const folderReady = await ensureFolder(item.folder);
    if (isErr(folderReady)) return folderReady;
    for (let attempt = 1; attempt <= MAX_SUFFIX; attempt += 1) {
      const filename = attempt === 1 ? item.filename : suffixedName(item.filename, attempt);
      const location = keyFor(item.folder, filename);
      const released = await releaseFailed(location);
      if (isErr(released)) return released;
      const taken = await locationTaken(location, item.id);
      if (isErr(taken)) return taken;
      if (taken.value) continue;
      const version = (item.trashVersion ?? 0) + 1;
      const restored = await db.updateMany<Document>(COLLECTION, { id: item.id, status: TRASHED, folder: item.folder, trashVersion: item.trashVersion }, { status: "ready", trashedAt: null, location, filename, updatedAt: now(), trashVersion: version });
      if (isErr(restored)) {
        if (restored.error.code === "CONFLICT") continue;
        return restored;
      }
      if (restored.value > 0) return ok({ filename, version });
      const again = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
      if (isErr(again)) return again;
      return ok(again.value?.status === TRASHED ? { changed: again.value } : null);
    }
    return err(locationConflict(keyFor(item.folder, item.filename)));
  };
  const bringBack = async (read: MediaItem): Promise<Result<{ filename: string; version: number } | null, MediaError>> => {
    let item = read;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const back = await bringBackInto(item);
      if (isErr(back)) return back;
      const outcome = back.value;
      if (outcome === null || !("changed" in outcome)) return ok(outcome);
      item = outcome.changed;
    }
    return err(failure("TRANSIENT", `media/default: ${read.id} kept changing while it was restored – restore it again`));
  };
  const trashOne = async (id: string): Promise<Result<{ item: MediaItem; version: number; unchanged: boolean } | null, MediaError>> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) return found;
      const item = found.value;
      if (item === null || (!isReady(item) && item.status !== TRASHED)) return ok(null);
      if (item.status === TRASHED) return ok({ item, version: item.trashVersion ?? 0, unchanged: true });
      const at = now();
      const version = (item.trashVersion ?? 0) + 1;
      const moved = await db.updateMany<Document>(COLLECTION, { id, ...READY, trashVersion: item.trashVersion }, { status: TRASHED, trashedAt: at, location: null, updatedAt: at, trashVersion: version });
      if (isErr(moved)) return moved;
      if (moved.value > 0) return ok({ item, version, unchanged: false });
    }
    return err(failure("TRANSIENT", `media/default: ${id} kept changing while it was trashed – trash it again`));
  };

  const moveToFolder = async (read: MediaItem, folder: string): Promise<Result<void, MediaError>> => {
    let item: MediaItem | null = read;
    for (let attempt = 0; attempt < 3 && item !== null && item.status !== REMOVING; attempt += 1) {
      const moved: Result<number, MediaError> = item.status === TRASHED
        ? await db.updateMany<Document>(COLLECTION, { id: item.id, status: TRASHED }, { folder })
        : await db.updateMany<Document>(COLLECTION, { id: item.id, ...LIVE }, { folder, location: keyFor(folder, item.filename), updatedAt: now() });
      if (isErr(moved) || moved.value > 0) return isErr(moved) ? moved : ok();
      const again: Result<MediaItem | null, MediaError> = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
      if (isErr(again)) return again;
      item = again.value;
    }
    return ok();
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

  const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
  const stripOne = async (item: MediaItem): Promise<Result<{ copyError: MediaError | null; changed: boolean }, MediaError>> => {
    const blob = await blobs.get(item.key);
    if (isErr(blob)) return blob;
    if (blob.value === null) return err(failure("NOT_FOUND", `media/default: the stored bytes of ${item.id} are missing`));
    const stripped = stripImageMetadata(blob.value);
    if (stripped.kind === "unsupported") return err(failure("UNSUPPORTED", `media/default: ${item.id} is not a JPEG, PNG, WebP or GIF file, so its metadata cannot be removed`));
    if (stripped.kind === "malformed") return err(failure("UNSUPPORTED", `media/default: ${item.id} could not be read to its end, so its metadata cannot be removed`));
    const current = sha256(blob.value);
    const cleaned = sha256(stripped.data);
    if (current === cleaned && item.checksum === cleaned && item.size === stripped.data.byteLength) {
      if (item.metadataState === "cleaned" || item.metadataState === "clean") return ok({ copyError: null, changed: false });
      const marked = await db.updateMany<Document>(COLLECTION, { id: item.id, ...READY, key: item.key }, { metadataState: "clean" });
      return isErr(marked) ? marked : ok({ copyError: null, changed: false });
    }
    if (current !== cleaned) {
      const rewritten = await blobs.put(item.key, stripped.data, { contentType: item.contentType });
      if (isErr(rewritten)) return rewritten;
    }
    const origin = item.sourceChecksum ?? item.checksum ?? current;
    const recorded = await db.updateMany<Document>(COLLECTION, { id: item.id, ...READY, key: item.key }, { size: stripped.data.byteLength, checksum: cleaned, sourceChecksum: origin === cleaned ? null : origin, updatedAt: now(), metadataState: "cleaned" });
    if (isErr(recorded)) return recorded;
    if (recorded.value === 0) return err(failure("CONFLICT", `media/default: ${item.id} changed while its metadata was removed – run it again`));
    const copied = await writeCopy(item.id);
    return ok({ copyError: isErr(copied) ? copied.error : null, changed: true });
  };

  const noteFailure = (outcome: MoveFailures, list: keyof MoveFailures, id: string, error: MediaError): void => {
    (outcome[list] ??= []).push({ id, message: error.message });
    logger.error(`media/default: ${list === "failed" ? "could not move" : "could not update the public copy of"} ${id}: ${error.message}`, { id, error: error.message });
  };

  const prepareUpload = (file: UploadedFile, folder: string, svgSanitized: boolean): Result<PreparedUpload, MediaError> => {
    const verified = verifiedMediaType(file.contentType, file.data);
    const contentType = canonicalMediaType(verified);
    const essence = contentType === null ? null : mediaTypeEssence(contentType);
    if (contentType === null || essence === null || !mediaTypeAllowed(config.allowedTypes, config.deniedTypes, essence)) {
      const declared = verified === file.contentType ? "" : ` (declared as ${JSON.stringify(file.contentType)})`;
      return err(failure("UNSUPPORTED", `media/default: type ${JSON.stringify(verified)}${declared} is not allowed`));
    }
    if (file.data.byteLength > config.maxBytes) return err(failure("PAYLOAD_TOO_LARGE", `media/default: file exceeds ${config.maxBytes} bytes`));
    const folderPath = safeFolder(folder);
    if (isErr(folderPath)) return folderPath;
    const sanitized = svgSanitized && essence === SVG;
    const name = nameFor(file.filename, contentType, sanitized);
    const stripped = stripImageMetadata(file.data);
    const stripping = config.stripImageMetadata !== false;
    const data = stripping && stripped.kind === "stripped" ? stripped.data : file.data;
    const checksum = createHash("sha256").update(data).digest("hex");
    const sent = data === file.data ? checksum : createHash("sha256").update(file.data).digest("hex");
    return ok({ file, contentType, essence, folder: folderPath.value, name, location: keyFor(folderPath.value, name), stripped, stripping, sanitized, data, checksum, sent });
  };
  const sameBytes = (item: MediaItem, prepared: PreparedUpload): boolean => (item.checksum !== null && [prepared.checksum, prepared.sent].includes(item.checksum)) || item.sourceChecksum === prepared.sent;
  const stillUploading = (item: MediaItem): boolean => item.status === "uploading" && now() - item.updatedAt < config.uploadStaleAfterMs;
  const uploadUnderWay = (id: string): MediaError => failure("TRANSIENT", `media/default: ${id} is still being uploaded – try again`);
  const idTaken = (id: string): MediaError => failure("CONFLICT", `media/default: ${id} already exists`, { details: { collection: COLLECTION, reason: "exists" } });

  const storeUpload = async (prepared: PreparedUpload, provenance: unknown, givenId: string | undefined): Promise<Result<Upload, MediaError>> => {
    const { file, contentType, essence, name, location, stripped, stripping, sanitized, data, checksum, sent } = prepared;
    const released = await releaseFailed(location);
    if (isErr(released)) return released;
    if (stripping && stripped.kind === "malformed") logWarn(logger, `media/default: could not remove the metadata from ${name}, it is stored as uploaded`, { name });
    if (givenId !== undefined) {
      const byId = await db.findOne<Document>(COLLECTION, { id: givenId });
      if (isErr(byId)) return byId;
      if (byId.value !== null) {
        const item = resolveWith(byId.value, fallbackLocale);
        if (stillUploading(item)) return err(uploadUnderWay(givenId));
        return isReady(item) && item.location === location && sameBytes(item, prepared) ? ok({ item, created: false }) : err(idTaken(givenId));
      }
    }
    const existing = await existingFor(location, [checksum, sent], sent);
    if (isErr(existing)) return existing;
    if (existing.value !== null) return givenId === undefined ? ok({ item: existing.value, created: false }) : err(locationConflict(location));
    if (stripping && config.unstrippableImages !== "store") {
      const refusal = unstrippableMessage(file.filename, stripped, essence, file.data);
      if (refusal !== null) return err(failure("UNSUPPORTED", refusal));
    }
    const parsedProvenance = parseProvenance(provenance);
    if (isErr(parsedProvenance)) return parsedProvenance;
    const size = essence.startsWith("image/") ? imageSize(data) : null;
    const id = givenId ?? randomUUID();
    const key = idKey(id, name);
    const at = now();
    const folderReady = await ensureFolder(prepared.folder);
    if (isErr(folderReady)) return folderReady;
    const metadataState = metadataStateOf(stripping, stripped, essence, file.data);
    const created = await db.createOne<Document>(COLLECTION, {
      id, filename: name, folder: prepared.folder, location, contentType, size: data.byteLength, key,
      checksum, sourceChecksum: sent === checksum ? null : sent, status: "uploading", createdAt: at, updatedAt: at,
      provenance: parsedProvenance.value, width: size?.width ?? null, height: size?.height ?? null, alt: {}, title: {}, description: {}, textOrigin: {}, svgSanitized: sanitized, metadataState,
    });
    if (isErr(created)) return created.error.code !== "CONFLICT" ? created : givenId !== undefined && created.error.details?.field !== "location" ? err(idTaken(givenId)) : err(locationConflict(location));
    const stored = await blobs.put(key, data, { contentType });
    if (isErr(stored)) {
      const marked = await db.updateOne(COLLECTION, id, { status: "failed", updatedAt: now() });
      if (isErr(marked)) logger.error(`media/default: could not mark ${id} as failed`, { id, key, error: marked.error.message });
      return stored;
    }
    if (config.publicCopy !== undefined) {
      const copied = await blobs.put(copyKey(id, name), data, { contentType: publishedTypeOf({ id, key, contentType, svgSanitized: sanitized }) });
      if (isErr(copied)) {
        const removedBlob = await blobs.remove(key);
        if (isErr(removedBlob)) logger.error(`media/default: could not delete blob ${key} after a failed public copy`, { id, key, error: removedBlob.error.message });
        const marked = await db.updateOne(COLLECTION, id, { status: "failed", updatedAt: now() });
        if (isErr(marked)) logger.error(`media/default: could not mark ${id} as failed`, { id, key, error: marked.error.message });
        return copied;
      }
    }
    const readyAt = now();
    const ready = await db.updateMany<Document>(COLLECTION, { id, status: "uploading" }, { status: "ready", updatedAt: readyAt });
    if (isErr(ready)) return ready;
    if (ready.value === 0) {
      if (config.publicCopy !== undefined) {
        const droppedCopy = await blobs.remove(copyKey(id, name));
        if (isErr(droppedCopy)) logger.error(`media/default: could not delete the copy of abandoned upload ${id}`, { id, key, error: droppedCopy.error.message });
      }
      const droppedBlob = await blobs.remove(key);
      if (isErr(droppedBlob)) logger.error(`media/default: could not delete blob ${key} of abandoned upload ${id}`, { id, key, error: droppedBlob.error.message });
      return err(failure("TRANSIENT", `media/default: the upload of ${name} took longer than uploadStaleAfterMs and was abandoned – upload it again`));
    }
    return ok({ item: resolveWith({ ...created.value, status: "ready", updatedAt: readyAt }, fallbackLocale), created: true });
  };

  const api: Media = {
    upload: async (file, folder = "", provenance, svgSanitized = false) => {
      const prepared = prepareUpload(file, folder, svgSanitized);
      return isErr(prepared) ? prepared : storeUpload(prepared.value, provenance, undefined);
    },
    async uploadWithId(id, file, folder = "", provenance, svgSanitized = false) {
      if (!isGeneratedId(id)) return err(failure("VALIDATION", "media/default: an item id taken from outside must be a lower-case UUID"));
      const prepared = prepareUpload(file, folder, svgSanitized);
      return isErr(prepared) ? prepared : storeUpload(prepared.value, provenance, id);
    },
    async planImport(id, file, folder = "", provenance, svgSanitized = false) {
      if (!isGeneratedId(id)) return err(failure("VALIDATION", "media/default: an item id taken from outside must be a lower-case UUID"));
      const prepared = prepareUpload(file, folder, svgSanitized);
      if (isErr(prepared)) return prepared;
      const parsedProvenance = parseProvenance(provenance);
      if (isErr(parsedProvenance)) return parsedProvenance;
      const byId = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(byId)) return byId;
      if (byId.value !== null) {
        const item = resolveWith(byId.value, fallbackLocale);
        if (stillUploading(item)) return err(uploadUnderWay(id));
        return ok(isReady(item) && item.location === prepared.value.location && sameBytes(item, prepared.value) ? { status: "unchanged", existingId: id } : { status: "conflict", existingId: id, reason: "exists" });
      }
      const atLocation = await db.findOne<Document>(COLLECTION, { location: prepared.value.location });
      if (isErr(atLocation)) return atLocation;
      if (atLocation.value === null) return ok({ status: "new" });
      const item = resolveWith(atLocation.value, fallbackLocale);
      if (!isReady(item)) return ok({ status: "new" });
      return ok(sameBytes(item, prepared.value) ? { status: "unchanged", existingId: item.id, reason: "same-file" } : { status: "conflict", existingId: item.id, reason: "location" });
    },
    async get(id, locale) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      if (row.value === null) return ok(null);
      const key = localeKey(locale);
      if (isErr(key)) return key;
      return ok(isReady(row.value) ? resolveWith(row.value, key.value) : null);
    },
    async list(options = {}) {
      noteRead({ kind: "type", type: MEDIA_READ_TYPE });
      const { folder, recursive, q, texts, sortBy, direction, locale, mediaKind, ...find } = options;
      const key = localeKey(locale);
      if (isErr(key)) return key;
      const query = q?.trim() || undefined;
      const matchesKind = (contentType: unknown): boolean => mediaKind === undefined || (typeof contentType === "string" && matchesMediaKind(contentType, mediaKind));
      if (folder !== undefined && recursive === true) {
        const prefix = safeFolder(folder);
        if (isErr(prefix)) return prefix;
        if (prefix.value !== "") {
          const found = await recursiveFolderItems(prefix.value);
          if (isErr(found)) return found;
          const matched = found.value.filter((i) => (query === undefined || searchMatches(i, query, texts === true)) && matchesKind(i.contentType));
          const sorted = sortItems(matched, sortBy, direction);
          const offset = find.offset ?? 0;
          const sliced = find.limit === undefined ? sorted.slice(offset) : sorted.slice(offset, offset + find.limit);
          return ok({ items: sliced.map((i) => resolveWith(i, key.value)), total: sorted.length });
        }
      }
      const filter: Record<string, unknown> = { ...READY };
      if (folder !== undefined) {
        const clean = safeFolder(folder);
        if (isErr(clean)) return clean;
        filter.folder = clean.value;
      }
      if (mediaKind === "image" || mediaKind === "video") filter.contentType = { like: `${mediaKind}/%` };
      const sort: Record<string, "asc" | "desc"> = { [sortBy ?? "createdAt"]: direction ?? (sortBy === undefined ? "desc" : "asc") };
      if (query !== undefined || mediaKind === "other") {
        if (query !== undefined && texts !== true) filter.filename = { like: `%${query}%` };
        const scanned = await scanAll(filter, sort);
        if (isErr(scanned)) return scanned;
        const candidates = scanned.value.filter((i) => (query === undefined || searchMatches(i, query, texts === true)) && matchesKind(i.contentType));
        const offset = find.offset ?? 0;
        const sliced = find.limit === undefined ? candidates.slice(offset) : candidates.slice(offset, offset + find.limit);
        return ok({ items: sliced.map((i) => resolveWith(i, key.value)), total: candidates.length });
      }
      const page = await db.findMany<Document>(COLLECTION, filter, { sort, ...find });
      if (isErr(page)) return page;
      return ok({ items: page.value.items.map((i) => resolveWith(i, key.value)), total: page.value.total });
    },
    async byIds(ids, locale) {
      for (const id of ids) noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      if (ids.length === 0) return ok([]);
      const key = localeKey(locale);
      if (isErr(key)) return key;
      const page = await db.findMany<Document>(COLLECTION, { id: { in: ids }, ...READY }, { limit: ids.length });
      if (isErr(page)) return page;
      const byId = new Map(page.value.items.map((i) => [i.id, resolveWith(i, key.value)]));
      return ok(ids.map((id) => byId.get(id)).filter((i): i is MediaItem => i !== undefined));
    },
    async folders() {
      const counts = new Map<string, number>();
      for (let offset = 0; ; offset += 500) {
        const page = await db.findMany<MediaItem>(COLLECTION, {}, { sort: { folder: "asc" }, limit: 500, offset });
        if (isErr(page)) return page;
        for (const item of page.value.items) if (isLive(item)) counts.set(item.folder, (counts.get(item.folder) ?? 0) + 1);
        if (page.value.items.length < 500) break;
      }
      for (let offset = 0; ; offset += 500) {
        const page = await db.findMany<{ id: string; path: string }>(FOLDERS, {}, { sort: { path: "asc" }, limit: 500, offset });
        if (isErr(page)) return page;
        for (const row of page.value.items) if (!counts.has(row.path)) counts.set(row.path, 0);
        if (page.value.items.length < 500) break;
      }
      for (const folder of [...counts.keys()]) {
        for (const parent of parentsOf(folder)) if (!counts.has(parent)) counts.set(parent, 0);
      }
      counts.delete("");
      return ok([...counts].map(([folder, count]) => ({ folder, count })).sort((a, b) => a.folder.localeCompare(b.folder)));
    },
    async update(id, patch, locale) {
      const found = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(found)) return found;
      const existing = found.value;
      if (existing === null) return ok(null);
      if (existing.status === REMOVING) {
        const finished = await removeItem(id);
        return isErr(finished) ? finished : ok(null);
      }
      if (existing.status === TRASHED) return ok(null);
      const key = localeKey(locale);
      if (isErr(key)) return key;
      const fields: Record<string, unknown> = { updatedAt: now() };
      if (patch.filename !== undefined) fields.filename = safeName(patch.filename);
      if (patch.folder !== undefined) {
        const clean = safeFolder(patch.folder);
        if (isErr(clean)) return clean;
        fields.folder = clean.value;
      }
      if (patch.provenance !== undefined) {
        const parsed = parseProvenance(patch.provenance);
        if (isErr(parsed)) return parsed;
        fields.provenance = parsed.value;
      }
      for (const field of TEXT_FIELDS) {
        const value = patch[field];
        if (value === undefined) continue;
        if (value !== null && typeof value !== "string") return err(failure("VALIDATION", `media/default: ${field} must be a string or null`));
        if (typeof value === "string") {
          const plain = checkPlainText(field, value);
          if (isErr(plain)) return plain;
        }
        const texts: Texts = { ...(boundaryCast<Texts | null | undefined>(existing[field], "host") ?? {}) };
        if (value === null || value === "") delete texts[key.value];
        else texts[key.value] = value;
        fields[field] = texts;
      }
      const origins = parseTextOriginPatch(patch.textOrigin, TEXT_FIELDS, Object.fromEntries(TEXT_FIELDS.map((field) => [field, patch[field]])));
      if (isErr(origins)) return origins;
      const changed = Object.fromEntries(TEXT_FIELDS.flatMap((field) => { const value = patch[field]; return value === undefined ? [] : [[field, value]]; }));
      if (Object.keys(changed).length > 0) fields.textOrigin = nextTextOrigins(existing.textOrigin, key.value, changed, origins.value);
      if (patch.filename !== undefined || patch.folder !== undefined) {
        const nextFolder = boundaryCast<string | undefined>(fields.folder, "host") ?? boundaryCast<string>(existing.folder, "host");
        const nextName = boundaryCast<string | undefined>(fields.filename, "host") ?? boundaryCast<string>(existing.filename, "host");
        const nextLocation = keyFor(nextFolder, nextName);
        if (nextLocation !== existing.location) {
          const free = await assertFreeLocation(nextLocation, id);
          if (isErr(free)) return free;
          const folderReady = await ensureFolder(nextFolder);
          if (isErr(folderReady)) return folderReady;
          fields.location = nextLocation;
        }
      }
      const written = await db.updateMany<Document>(COLLECTION, { id, ...LIVE }, fields);
      if (isErr(written)) return written;
      if (written.value === 0) return ok(null);
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      return ok(row.value === null ? null : resolveWith(row.value, key.value));
    },
    async read(id) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      if (row.value === null || !isReady(row.value)) return ok(null);
      return withBytes(resolveWith(row.value, fallbackLocale), true);
    },
    async serveFile(id, name) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      if (row.value === null || !isReady(row.value)) return ok(null);
      const item = resolveWith(row.value, fallbackLocale);
      if (publishedFileOf(item).name !== name) return ok(null);
      return withBytes(item, true);
    },
    async file(id) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await availableRow(id);
      if (isErr(row)) return err(transientOnly(row.error));
      return ok(row.value === null ? null : mediaFileOf(row.value));
    },
    async files(ids) {
      const unique = [...new Set(ids)];
      for (const id of unique) noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const byId = new Map<string, MediaFile>();
      for (let i = 0; i < unique.length; i += IDS_CHUNK) {
        const chunk = unique.slice(i, i + IDS_CHUNK);
        const page = await db.findMany<MediaItem>(COLLECTION, { id: { in: chunk }, ...AVAILABLE }, { limit: chunk.length });
        if (isErr(page)) return err(transientOnly(page.error));
        for (const row of page.value.items) byId.set(row.id, mediaFileOf(row));
      }
      return ok(unique.flatMap((id) => byId.get(id) ?? []));
    },
    async load(id) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await availableRow(id);
      if (isErr(row)) return err(transientOnly(row.error));
      if (row.value === null) return ok(null);
      const loaded = await withBytes(row.value, false);
      if (isErr(loaded)) return err(transientOnly(loaded.error));
      if (loaded.value === null) return ok(null);
      const answer: LoadedMediaFile = { file: mediaFileOf(loaded.value.item), data: loaded.value.data };
      return ok(answer);
    },
    async scan(filter, options) {
      const { limit } = options;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT) throw new Error(`media/default: scan limit must be an integer from 1 to ${MAX_SCAN_LIMIT}, got ${limit}`);
      noteRead({ kind: "type", type: MEDIA_READ_TYPE });
      const scanned = await scanReady(filter, options.after ?? null, limit);
      return isErr(scanned) ? err(transientOnly(scanned.error)) : scanned;
    },
    async count(filter) {
      noteRead({ kind: "type", type: MEDIA_READ_TYPE });
      const where = countableByStore(filter);
      if (where !== null) {
        const counted = await db.count(COLLECTION, where);
        return isErr(counted) ? err(transientOnly(counted.error)) : counted;
      }
      let total = 0;
      let after: string | null = null;
      for (;;) {
        const page = await scanReady(filter, after, SCAN_PAGE);
        if (isErr(page)) return err(transientOnly(page.error));
        total += page.value.items.length;
        if (page.value.next === null) return ok(total);
        after = page.value.next;
      }
    },
    remove: removeItem,
    async createFolder(path) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return err(failure("VALIDATION", "media/default: folder path must not be empty"));
      const created = await ensureFolder(clean.value);
      if (isErr(created)) return created;
      const count = await db.count(COLLECTION, { folder: clean.value, ...LIVE });
      if (isErr(count)) return count;
      return ok({ folder: clean.value, count: count.value });
    },
    async renameFolder(from, to) {
      const source = safeFolder(from);
      if (isErr(source)) return source;
      const target = safeFolder(to);
      if (isErr(target)) return target;
      if (source.value === "" || target.value === "") return err(failure("VALIDATION", "media/default: folder path must not be empty"));
      const sourceExists = await folderExists(source.value);
      if (isErr(sourceExists)) return sourceExists;
      if (!sourceExists.value) return ok(null);
      if (target.value === source.value || target.value.startsWith(`${source.value}/`)) return err(failure("CONFLICT", `media/default: cannot move ${source.value} into itself`));
      const targetExists = await folderExists(target.value);
      if (isErr(targetExists)) return targetExists;
      if (targetExists.value) return err(failure("CONFLICT", `media/default: folder ${target.value} already exists`));
      const inSubtree = await subtreeItems(source.value);
      if (isErr(inSubtree)) return inSubtree;
      const found = await finishRemoving(inSubtree.value);
      if (isErr(found)) return found;
      const retarget = (folder: string): string => target.value + folder.slice(source.value.length);
      const live = found.value.filter(isLive);
      for (const item of live) {
        const free = await assertFreeLocation(keyFor(retarget(item.folder), item.filename), item.id);
        if (isErr(free)) return free;
      }
      for (const item of found.value) {
        const moved = await moveToFolder(item, retarget(item.folder));
        if (isErr(moved)) return moved;
      }
      const page = await db.findMany<{ id: string; path: string }>(FOLDERS, { path: source.value }, { limit: 1 });
      if (isErr(page)) return page;
      const rows = [...page.value.items];
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", source.value, async (row) => {
        rows.push(row);
        return ok();
      });
      if (isErr(nested)) return nested;
      for (const row of rows) {
        const renamed = await db.updateOne(FOLDERS, row.id, { path: retarget(row.path) });
        if (isErr(renamed)) return renamed;
      }
      const folderReady = await ensureFolder(target.value);
      if (isErr(folderReady)) return folderReady;
      return ok({ folder: target.value, moved: live.length });
    },
    async folderItems(path, recursive) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return ok(null);
      const exists = await folderExists(clean.value);
      if (isErr(exists)) return exists;
      if (!exists.value) return ok(null);
      const inSubtree = await subtreeItems(clean.value);
      if (isErr(inSubtree)) return inSubtree;
      const found = inSubtree.value.filter(isLive);
      let subfolders = 0;
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async () => {
        subfolders += 1;
        return ok();
      });
      if (isErr(nested)) return nested;
      if (!recursive && (found.length > 0 || subfolders > 0)) return err(failure("CONFLICT", `media/default: folder ${clean.value} is not empty`));
      return ok({ path: clean.value, ids: found.map((i) => i.id) });
    },
    async removeFolder(path) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return ok(null);
      const exists = await folderExists(clean.value);
      if (isErr(exists)) return exists;
      if (!exists.value) return ok(null);
      const found = await subtreeItems(clean.value);
      if (isErr(found)) return found;
      const ids: string[] = [];
      for (const item of found.value) {
        if (item.status === TRASHED) continue;
        const removed = await removeItem(item.id);
        if (isErr(removed)) return removed;
        ids.push(item.id);
      }
      const subfolderIds: string[] = [];
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async (row) => {
        subfolderIds.push(row.id);
        return ok();
      });
      if (isErr(nested)) return nested;
      const removedFolder = await db.deleteMany(FOLDERS, { path: clean.value });
      if (isErr(removedFolder)) return removedFolder;
      if (subfolderIds.length > 0) {
        const removedSubfolders = await db.deleteMany(FOLDERS, { id: { in: subfolderIds } });
        if (isErr(removedSubfolders)) return removedSubfolders;
      }
      return ok({ ok: true, removed: ids.length, ids });
    },
    async trash(ids) {
      const outcome: MoveOutcome = { ids: [], unchanged: [], skipped: [], trashVersions: {} };
      let firstError: MediaError | null = null;
      for (const id of new Set(ids)) {
        const moved = await trashOne(id);
        if (isErr(moved)) {
          firstError ??= moved.error;
          noteFailure(outcome, "failed", id, moved.error);
          continue;
        }
        if (moved.value === null) {
          outcome.skipped.push({ id, reason: "not_found" });
          continue;
        }
        if (moved.value.unchanged) outcome.unchanged.push(id);
        outcome.ids.push(id);
        outcome.trashVersions[id] = moved.value.version;
        const dropped = await dropCopy(moved.value.item);
        if (isErr(dropped)) {
          noteFailure(outcome, "copyFailed", id, dropped.error);
          continue;
        }
        const restoredMeanwhile = await writeCopy(id);
        if (isErr(restoredMeanwhile)) noteFailure(outcome, "copyFailed", id, restoredMeanwhile.error);
      }
      return outcome.ids.length === 0 && firstError !== null ? err(firstError) : ok(outcome);
    },
    async trashFolder(path) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return ok(null);
      const exists = await folderExists(clean.value);
      if (isErr(exists)) return exists;
      const inSubtree = await subtreeItems(clean.value);
      if (isErr(inSubtree)) return inSubtree;
      const movable = inSubtree.value.filter((item) => isReady(item) || item.status === TRASHED).map((item) => item.id);
      if (!exists.value && movable.length === 0) return ok(null);
      const trashed = await api.trash(movable);
      if (isErr(trashed)) return trashed;
      for (const item of inSubtree.value) {
        if (isReady(item) || !isLive(item) || item.location === null) continue;
        const released = await releaseFailed(item.location);
        if (isErr(released)) return released;
      }
      const { copyFailed, failed } = trashed.value;
      const outcome = { path: clean.value, ids: trashed.value.ids, unchanged: trashed.value.unchanged, trashVersions: trashed.value.trashVersions, ...(copyFailed === undefined ? {} : { copyFailed }), ...(failed === undefined ? {} : { failed }) };
      if (failed !== undefined) return ok(outcome);
      const removed = await db.deleteMany(FOLDERS, { path: clean.value });
      if (isErr(removed)) return removed;
      const subfolderIds: string[] = [];
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async (row) => {
        subfolderIds.push(row.id);
        return ok();
      });
      if (isErr(nested)) return nested;
      if (subfolderIds.length > 0) {
        const removedSubfolders = await db.deleteMany(FOLDERS, { id: { in: subfolderIds } });
        if (isErr(removedSubfolders)) return removedSubfolders;
      }
      return ok(outcome);
    },
    async restore(ids) {
      const outcome: RestoreOutcome = { ids: [], unchanged: [], skipped: [], renamed: [], trashVersions: {} };
      let firstError: MediaError | null = null;
      const failed = (id: string, error: MediaError): void => {
        firstError ??= error;
        noteFailure(outcome, "failed", id, error);
      };
      for (const id of new Set(ids)) {
        const found = await db.findOne<MediaItem>(COLLECTION, { id });
        if (isErr(found)) {
          failed(id, found.error);
          continue;
        }
        const item = found.value;
        if (item === null || (!isReady(item) && item.status !== TRASHED)) {
          outcome.skipped.push({ id, reason: "not_found" });
          continue;
        }
        let version = item.trashVersion ?? 0;
        if (item.status === TRASHED) {
          const back = await bringBack(item);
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
              outcome.skipped.push({ id, reason: "not_found" });
              continue;
            }
            outcome.unchanged.push(id);
            version = again.value.trashVersion ?? 0;
          } else {
            version = back.value.version;
            if (back.value.filename !== item.filename) outcome.renamed.push({ id, from: item.filename, to: back.value.filename });
          }
        } else outcome.unchanged.push(id);
        outcome.ids.push(id);
        outcome.trashVersions[id] = version;
        const copied = await writeCopy(id);
        if (isErr(copied)) noteFailure(outcome, "copyFailed", id, copied.error);
      }
      return outcome.ids.length === 0 && firstError !== null ? err(firstError) : ok(outcome);
    },
    async listTrash(options = {}) {
      const key = localeKey(options.locale);
      if (isErr(key)) return key;
      const filter: Record<string, unknown> = { status: TRASHED };
      const query = options.q?.trim() || undefined;
      if (query !== undefined && options.texts !== true) filter.filename = { like: `%${query}%` };
      const sort: Record<string, "asc" | "desc"> = { trashedAt: "desc", id: "asc" };
      const scanned = await scanAll(filter, sort);
      if (isErr(scanned)) return scanned;
      const matched = scanned.value.filter((row) => query === undefined || searchMatches(row, query, options.texts === true));
      const offset = options.offset ?? 0;
      const sliced = options.limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + options.limit);
      const items = sliced.map((row): TrashedItem => {
        const item = resolveWith(row, key.value);
        const trashedAt = item.trashedAt ?? item.updatedAt;
        return { ...item, trashedAt, expiresAt: trashedAt + retentionMs };
      });
      return ok({ items, total: matched.length });
    },
    async trashIds(options = {}) {
      const filter: Record<string, unknown> = { status: TRASHED };
      if (options.expired === true) filter.trashedAt = { lte: now() - retentionMs };
      const ids: string[] = [];
      const walked = await eachItem(filter, async (item) => {
        ids.push(item.id);
        return ok();
      });
      return isErr(walked) ? walked : ok(ids);
    },
    async selectTrash(ids) {
      const outcome: TrashOutcome = { ids: [], skipped: [] };
      for (const id of new Set(ids)) {
        const found = await db.findOne<MediaItem>(COLLECTION, { id });
        if (isErr(found)) return found;
        if (found.value?.status === TRASHED || found.value?.status === REMOVING) outcome.ids.push(id);
        else outcome.skipped.push({ id, reason: found.value !== null && isReady(found.value) ? "not_trashed" : "not_found" });
      }
      return ok(outcome);
    },
    async purge(ids) {
      const outcome: TrashOutcome = { ids: [], skipped: [] };
      for (const id of new Set(ids)) {
        const ended = await db.updateMany(COLLECTION, { id, status: TRASHED }, { status: REMOVING });
        if (isErr(ended)) return ended;
        if (ended.value === 0) {
          const found = await db.findOne<MediaItem>(COLLECTION, { id });
          if (isErr(found)) return found;
          if (found.value?.status !== REMOVING) {
            outcome.skipped.push({ id, reason: found.value !== null && isReady(found.value) ? "not_trashed" : "not_found" });
            continue;
          }
        }
        const removed = await removeItem(id);
        if (isErr(removed)) return removed;
        outcome.ids.push(id);
      }
      return ok(outcome);
    },
    async stripStored(options = {}) {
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
          const item = resolveWith(row, fallbackLocale);
          cursor = item.id;
          outcome.counts.scanned += 1;
          const stripped = await stripOne(item);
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
      const left = await countPending();
      if (isErr(left)) return left;
      outcome.pending = left.value;
      return ok(outcome);
    },
    async metadataStatus() {
      if (config.stripImageMetadata === false) return ok({ pending: 0, uncleanable: [] });
      const pending = await countPending();
      if (isErr(pending)) return pending;
      const uncleanable: MetadataStatus["uncleanable"] = [];
      const collect = async (item: MediaItem): Promise<Result<void, MediaError>> => {
        uncleanable.push({ id: item.id, filename: item.filename, contentType: item.contentType });
        return ok();
      };
      for (const filter of [{ ...READY, metadataState: "uncleanable" }, unmarked(UNSTRIPPABLE_TYPES)]) {
        const walked = await eachItem(filter, collect);
        if (isErr(walked)) return walked;
      }
      return ok({ pending: pending.value, uncleanable });
    },
    async reconcile(options = {}) {
      const storedIds = new Set<string>();
      const rowsWithoutBlob: string[] = [];
      const recorded = new Set<string>();
      const legacyWalked = await eachRow<Document>(LEGACY_KEYS, {}, async (row) => {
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
      const walked = await eachItem({}, async (item) => {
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
    },
    async syncPublic() {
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
      const processed = await eachItem({}, async (visited) => {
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
          const finished = await removeItem(item.id);
          if (isErr(finished)) return finished;
          if (depth1.delete(copyKey(item.id, publishedFileOf(item).name))) removed += 1;
          return ok();
        }
        if (status === "failed") {
          const droppedCopy = await removeCopyIfListed(copyKey(item.id, publishedFileOf(item).name));
          if (isErr(droppedCopy)) return droppedCopy;
          const droppedBlob = await blobs.remove(item.key);
          if (isErr(droppedBlob)) return droppedBlob;
          return ok();
        }
        if (!isReady({ status })) return ok();
        const key = copyKey(item.id, publishedFileOf(item).name);
        expected.add(key);
        const entry = depth1.get(key);
        if (entry !== undefined && entry.size === item.size) return ok();
        const original = await blobs.get(item.key);
        if (isErr(original)) return original;
        if (original.value === null) {
          const still = await readyRow(item.id);
          if (isErr(still)) return still;
          if (still.value === null) {
            expected.delete(key);
            return ok();
          }
          missing += 1;
          logger.error(`media/default: blob ${item.key} for ${item.id} is missing, its public copy was not written`, { id: item.id, key: item.key });
          return ok();
        }
        const put = await blobs.put(key, original.value, { contentType: publishedTypeOf(item) });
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
        const current = await readyRow(entry.id);
        if (isErr(current)) return current;
        if (current.value !== null && copyKey(entry.id, publishedFileOf(current.value).name) === key) continue;
        const dropped = await blobs.remove(key);
        if (isErr(dropped)) return dropped;
        const after = await readyRow(entry.id);
        if (isErr(after)) return after;
        if (after.value !== null && copyKey(entry.id, publishedFileOf(after.value).name) === key) {
          const rewritten = await writeCopy(entry.id);
          if (isErr(rewritten)) return rewritten;
          continue;
        }
        removed += 1;
      }
      return ok({ written, removed, missing });
    },
    toPublicItem(item) {
      return {
        id: item.id,
        path: publicUrlOf(config, item.id, publishedFileOf(item).name),
        filename: item.filename,
        folder: item.folder,
        contentType: item.contentType,
        size: item.size,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        provenance: item.provenance,
        width: item.width,
        height: item.height,
        alt: item.alt,
        title: item.title,
        description: item.description,
        textOrigin: item.textOrigin,
      };
    },
    publicCopyEnabled() {
      return config.publicCopy !== undefined;
    },
    anonymousListAllowed() {
      return config.anonymousList === "all";
    },
    listLimits() {
      const max = config.maxLimit ?? 200;
      return { max, fallback: config.defaultLimit ?? max };
    },
    sanitizesSvg(runId) {
      return sanitizedRuns.has(runId);
    },
    attach(kestrel) {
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
    },
    async exportTo(dir) {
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
    },
  };

  return api;
}
