import type { LoadedMediaFile, MediaFile } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaChecksums, MediaTextOrigin, MediaViewItem } from "@michaelthielemann/kestrel-contracts/media-view";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { noteRead } from "@michaelthielemann/kestrel/reads";
import type { Runtime } from "./runtime.ts";
import type { TextOrigin } from "./textOrigin.ts";
import type { Media, MediaItem } from "./types.ts";
import { AVAILABLE, COLLECTION, IDS_CHUNK, MAX_SCAN_LIMIT, MEDIA_READ_TYPE, READY, SCAN_PAGE } from "./constants.ts";
import {
  countableByStore,
  isReady,
  matchesMediaKind,
  mediaFileOf,
  safeFolder,
  sortItems,
  transientOnly,
} from "./helpers.ts";
import { searchMatches } from "./searchTexts.ts";
import { publicUrlOf, publishedFileOf } from "./publicNames.ts";

function kindOf(origin: TextOrigin | null): MediaTextOrigin | null {
  return origin === null ? null : { kind: origin.kind };
}

export function createReads(rt: Runtime) {
  const { config, db, fallbackLocale } = rt.env;

  const get: Media["get"] = async (id, locale) => {
    noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    const row = await db.findOne<Document>(COLLECTION, { id });
    if (isErr(row)) return row;
    if (row.value === null) return ok(null);
    const key = rt.rows.localeKey(locale);
    if (isErr(key)) return key;
    return ok(isReady(row.value) ? rt.rows.resolveWith(row.value, key.value) : null);
  };

  const list: Media["list"] = async (options = {}) => {
    noteRead({ kind: "type", type: MEDIA_READ_TYPE });
    const { folder, recursive, q, texts, sortBy, direction, locale, mediaKind, ...find } = options;
    const key = rt.rows.localeKey(locale);
    if (isErr(key)) return key;
    const query = q?.trim() || undefined;
    const matchesKind = (contentType: unknown): boolean =>
      mediaKind === undefined || (typeof contentType === "string" && matchesMediaKind(contentType, mediaKind));
    if (folder !== undefined && recursive === true) {
      const prefix = safeFolder(folder);
      if (isErr(prefix)) return prefix;
      if (prefix.value !== "") {
        const found = await rt.rows.subtreeItems(prefix.value);
        if (isErr(found)) return found;
        const matched = found.value.filter(
          (i) =>
            isReady(i) &&
            (query === undefined || searchMatches(i, query, texts === true)) &&
            matchesKind(i.contentType),
        );
        const sorted = sortItems(matched, sortBy, direction);
        const offset = find.offset ?? 0;
        const sliced = find.limit === undefined ? sorted.slice(offset) : sorted.slice(offset, offset + find.limit);
        return ok({ items: sliced.map((i) => rt.rows.resolveWith(i, key.value)), total: sorted.length });
      }
    }
    const filter: Record<string, unknown> = { ...READY };
    if (folder !== undefined) {
      const clean = safeFolder(folder);
      if (isErr(clean)) return clean;
      filter.folder = clean.value;
    }
    if (mediaKind === "image" || mediaKind === "video") filter.contentType = { like: `${mediaKind}/%` };
    const sort: Record<string, "asc" | "desc"> = {
      [sortBy ?? "createdAt"]: direction ?? (sortBy === undefined ? "desc" : "asc"),
    };
    if (query !== undefined || mediaKind === "other") {
      if (query !== undefined && texts !== true) filter.filename = { like: `%${query}%` };
      const scanned = await rt.rows.itemsMatching(filter);
      if (isErr(scanned)) return scanned;
      const matched = scanned.value.filter(
        (i) => (query === undefined || searchMatches(i, query, texts === true)) && matchesKind(i.contentType),
      );
      const candidates = sortItems(matched, sortBy, direction);
      const offset = find.offset ?? 0;
      const sliced =
        find.limit === undefined ? candidates.slice(offset) : candidates.slice(offset, offset + find.limit);
      return ok({ items: sliced.map((i) => rt.rows.resolveWith(i, key.value)), total: candidates.length });
    }
    const page = await db.findMany<Document>(COLLECTION, filter, { sort, ...find, withTotal: true });
    if (isErr(page)) return page;
    return ok({ items: page.value.items.map((i) => rt.rows.resolveWith(i, key.value)), total: page.value.total });
  };

  const byIds: Media["byIds"] = async (ids, locale) => {
    for (const id of ids) noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    if (ids.length === 0) return ok([]);
    const key = rt.rows.localeKey(locale);
    if (isErr(key)) return key;
    const page = await db.findMany<Document>(COLLECTION, { id: { in: ids }, ...READY }, { limit: ids.length });
    if (isErr(page)) return page;
    const byId = new Map(page.value.items.map((i) => [i.id, rt.rows.resolveWith(i, key.value)]));
    return ok(ids.map((id) => byId.get(id)).filter((i): i is MediaItem => i !== undefined));
  };

  const read: Media["read"] = async (id) => {
    noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    const row = await db.findOne<Document>(COLLECTION, { id });
    if (isErr(row)) return row;
    if (row.value === null || !isReady(row.value)) return ok(null);
    return rt.rows.withBytes(rt.rows.resolveWith(row.value, fallbackLocale), true);
  };

  const serveFile: Media["serveFile"] = async (id, name) => {
    noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    const row = await db.findOne<Document>(COLLECTION, { id });
    if (isErr(row)) return row;
    if (row.value === null || !isReady(row.value)) return ok(null);
    const item = rt.rows.resolveWith(row.value, fallbackLocale);
    if (publishedFileOf(item).name !== name) return ok(null);
    return rt.rows.withBytes(item, true);
  };

  const file: Media["file"] = async (id) => {
    noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    const row = await rt.rows.availableRow(id);
    if (isErr(row)) return err(transientOnly(row.error));
    return ok(row.value === null ? null : mediaFileOf(row.value));
  };

  const files: Media["files"] = async (ids) => {
    const unique = [...new Set(ids)];
    for (const id of unique) noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    const byId = new Map<string, MediaFile>();
    for (let i = 0; i < unique.length; i += IDS_CHUNK) {
      const chunk = unique.slice(i, i + IDS_CHUNK);
      const page = await db.findMany<MediaItem>(
        COLLECTION,
        { id: { in: chunk }, ...AVAILABLE },
        { limit: chunk.length },
      );
      if (isErr(page)) return err(transientOnly(page.error));
      for (const row of page.value.items) byId.set(row.id, mediaFileOf(row));
    }
    return ok(unique.flatMap((id) => byId.get(id) ?? []));
  };

  const checksumsOf: Media["checksumsOf"] = async (ids) => {
    const unique = [...new Set(ids)];
    const known = new Map<string, MediaChecksums>();
    for (let i = 0; i < unique.length; i += IDS_CHUNK) {
      const chunk = unique.slice(i, i + IDS_CHUNK);
      const page = await db.findMany<MediaItem>(COLLECTION, { id: { in: chunk }, ...READY }, { limit: chunk.length });
      if (isErr(page)) return err(transientOnly(page.error));
      for (const { id, checksum, sourceChecksum, replaceClaim, replaced } of page.value.items) {
        if (typeof checksum !== "string" || (replaceClaim ?? null) !== null) continue;
        const checksums = typeof sourceChecksum === "string" ? [checksum, sourceChecksum] : [checksum];
        known.set(id, { id, checksums, replaced: replaced === true });
      }
    }
    return ok(unique.flatMap((id) => known.get(id) ?? []));
  };

  const viewsOf: Media["viewsOf"] = async (ids, options = {}) => {
    const unique = [...new Set(ids)];
    for (const id of unique) noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    const key = rt.rows.localeKey(options.locale);
    if (isErr(key)) return key;
    const views = new Map<string, MediaViewItem>();
    for (let i = 0; i < unique.length; i += IDS_CHUNK) {
      const chunk = unique.slice(i, i + IDS_CHUNK);
      const page = await db.findMany<Document>(COLLECTION, { id: { in: chunk }, ...READY }, { limit: chunk.length });
      if (isErr(page)) return err(transientOnly(page.error));
      for (const row of page.value.items) {
        const { id, path, alt, title, description, provenance, textOrigin } = toPublicItem(
          rt.rows.resolveWith(row, key.value),
        );
        views.set(id, {
          id,
          path,
          alt,
          title,
          description,
          provenance: { origin: provenance.origin },
          textOrigin: {
            alt: kindOf(textOrigin.alt),
            title: kindOf(textOrigin.title),
            description: kindOf(textOrigin.description),
          },
        });
      }
    }
    return ok(unique.flatMap((id) => views.get(id) ?? []));
  };

  const load: Media["load"] = async (id) => {
    noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
    const row = await rt.rows.availableRow(id);
    if (isErr(row)) return err(transientOnly(row.error));
    if (row.value === null) return ok(null);
    const loaded = await rt.rows.withBytes(row.value, false);
    if (isErr(loaded)) return err(transientOnly(loaded.error));
    if (loaded.value === null) return ok(null);
    const answer: LoadedMediaFile = { file: mediaFileOf(loaded.value.item), data: loaded.value.data };
    return ok(answer);
  };

  const scan: Media["scan"] = async (filter, options) => {
    const { limit } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT)
      throw new Error(`media/default: scan limit must be an integer from 1 to ${MAX_SCAN_LIMIT}, got ${limit}`);
    noteRead({ kind: "type", type: MEDIA_READ_TYPE });
    const scanned = await rt.rows.scanReady(filter, options.after ?? null, limit);
    return isErr(scanned) ? err(transientOnly(scanned.error)) : scanned;
  };

  const count: Media["count"] = async (filter) => {
    noteRead({ kind: "type", type: MEDIA_READ_TYPE });
    const where = countableByStore(filter);
    if (where !== null) {
      const counted = await db.count(COLLECTION, where);
      return isErr(counted) ? err(transientOnly(counted.error)) : counted;
    }
    let total = 0;
    let after: string | null = null;
    for (;;) {
      const page = await rt.rows.scanReady(filter, after, SCAN_PAGE);
      if (isErr(page)) return err(transientOnly(page.error));
      total += page.value.items.length;
      if (page.value.next === null) return ok(total);
      after = page.value.next;
    }
  };

  const toPublicItem: Media["toPublicItem"] = (item) => {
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
  };

  const anonymousListAllowed: Media["anonymousListAllowed"] = () => {
    return config.anonymousList === "all";
  };

  const listLimits: Media["listLimits"] = () => {
    const max = config.maxLimit ?? 200;
    return { max, fallback: config.defaultLimit ?? max };
  };

  const originalsReplaceable: Media["originalsReplaceable"] = () => config.replaceOriginals === true;

  return {
    originalsReplaceable,
    get,
    list,
    byIds,
    read,
    serveFile,
    file,
    files,
    viewsOf,
    checksumsOf,
    load,
    scan,
    count,
    toPublicItem,
    anonymousListAllowed,
    listLimits,
  };
}
