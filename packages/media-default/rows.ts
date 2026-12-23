import { randomUUID } from "node:crypto";
import type { MediaFile, MediaFilter } from "@michaelthielemann/kestrel-contracts/media";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { mediaTypeAllowed } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Document, Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { errorData } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";
import type { MediaError, MediaItem, RowClaim, Texts } from "./types.ts";
import { COLLECTION, FOLDERS, LIVE, ORIGINAL_HINT, READY, SCAN_PAGE, STRIPPABLE_TYPES, TEXT_FIELDS } from "./constants.ts";
import { isAvailable, isLive, isReady, mediaFileOf } from "./helpers.ts";
import { textOriginsIn } from "./textOrigin.ts";

export function createRows(rt: Runtime) {
  const { config, blobs, db, logger, now, fallbackLocale } = rt.env;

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

  const localeKey = (locale: string | undefined): Result<string, KestrelError<"VALIDATION">> => {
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
    const lost = `media/default: the original of ${item.id} is missing at ${item.key}, so its bytes could not be loaded`;
    if (throwWhenLost) throw Object.assign(new Error(lost), { hint: ORIGINAL_HINT });
    logger.error(lost, { id: item.id, key: item.key, hint: ORIGINAL_HINT });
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

  const claimed = (row: Pick<MediaItem, "replaceUntil">): boolean => (row.replaceUntil ?? 0) > now();

  const updateUnclaimed = async (base: Filter, patch: Record<string, unknown>): Promise<Result<number, MediaError>> => {
    for (const free of [{ replaceUntil: { eq: null } }, { replaceUntil: { lte: now() } }]) {
      const updated = await db.updateMany<Document>(COLLECTION, { ...base, ...free }, patch);
      if (isErr(updated) || updated.value > 0) return updated;
    }
    return ok(0);
  };

  const claim = async (item: MediaItem): Promise<Result<RowClaim | null, MediaError>> => {
    if (claimed(item)) return ok(null);
    const token = randomUUID();
    const guard = { id: item.id, ...READY, key: item.key, checksum: item.checksum ?? { eq: null }, updatedAt: { eq: item.updatedAt ?? null } };
    const taken = await db.updateMany<Document>(COLLECTION, { ...guard, replaceClaim: { eq: item.replaceClaim ?? null }, replaceUntil: { eq: item.replaceUntil ?? null } }, { replaceClaim: token, replaceUntil: now() + config.uploadStaleAfterMs });
    if (isErr(taken)) return taken;
    if (taken.value === 0) return ok(null);
    return ok({
      owns: async () => {
        const found = await db.findOne<Document>(COLLECTION, { id: item.id, replaceClaim: token });
        return !isErr(found) && found.value !== null;
      },
      record: (patch) => db.updateMany<Document>(COLLECTION, { ...guard, replaceClaim: { eq: token } }, { ...patch, replaceClaim: null, replaceUntil: null }),
      release: async () => {
        const released = await db.updateMany<Document>(COLLECTION, { id: item.id, replaceClaim: token }, { replaceClaim: null, replaceUntil: null });
        if (isErr(released)) logger.error(`media/default: could not release the claim on ${item.id}`, { id: item.id, ...errorData(released.error) });
      },
    });
  };

  return { claimed, updateUnclaimed, claim, eachRow, eachItem, unmarked, countPending, eachInSubtree, recursiveFolderItems, scanAll, subtreeItems, folderExists, localeKey, resolveWith, readyRow, availableRow, withBytes, scanReady };
}
