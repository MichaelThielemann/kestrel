import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Runtime } from "./runtime.ts";
import type { Media, MediaItem, Texts } from "./types.ts";
import { COLLECTION, FOLDERS, LIVE, REMOVING, TEXT_FIELDS, TRASHED } from "./constants.ts";
import { checkPlainText, isLive, keyFor, parentsOf, parseProvenance, safeFolder } from "./helpers.ts";
import { nextTextOrigins, parseTextOriginPatch } from "./textOrigin.ts";
import { safeName } from "./names.ts";

export function createEditing(rt: Runtime) {
  const { db, now } = rt.env;

  const folders: Media["folders"] = async () => {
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
  };

  const update: Media["update"] = async (id, patch, locale) => {
    const found = await db.findOne<Document>(COLLECTION, { id });
    if (isErr(found)) return found;
    const existing = found.value;
    if (existing === null) return ok(null);
    if (existing.status === REMOVING) {
      const finished = await rt.removal.removeItem(id);
      return isErr(finished) ? finished : ok(null);
    }
    if (existing.status === TRASHED) return ok(null);
    const key = rt.rows.localeKey(locale);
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
        const free = await rt.locations.assertFreeLocation(nextLocation, id);
        if (isErr(free)) return free;
        const folderReady = await rt.locations.ensureFolder(nextFolder);
        if (isErr(folderReady)) return folderReady;
        fields.location = nextLocation;
      }
    }
    const written = await db.updateMany<Document>(COLLECTION, { id, ...LIVE }, fields);
    if (isErr(written)) return written;
    if (written.value === 0) return ok(null);
    const row = await db.findOne<Document>(COLLECTION, { id });
    if (isErr(row)) return row;
    return ok(row.value === null ? null : rt.rows.resolveWith(row.value, key.value));
  };

  const createFolder: Media["createFolder"] = async (path) => {
    const clean = safeFolder(path);
    if (isErr(clean)) return clean;
    if (clean.value === "") return err(failure("VALIDATION", "media/default: folder path must not be empty"));
    const created = await rt.locations.ensureFolder(clean.value);
    if (isErr(created)) return created;
    const count = await db.count(COLLECTION, { folder: clean.value, ...LIVE });
    if (isErr(count)) return count;
    return ok({ folder: clean.value, count: count.value });
  };

  const renameFolder: Media["renameFolder"] = async (from, to) => {
    const source = safeFolder(from);
    if (isErr(source)) return source;
    const target = safeFolder(to);
    if (isErr(target)) return target;
    if (source.value === "" || target.value === "") return err(failure("VALIDATION", "media/default: folder path must not be empty"));
    const sourceExists = await rt.rows.folderExists(source.value);
    if (isErr(sourceExists)) return sourceExists;
    if (!sourceExists.value) return ok(null);
    if (target.value === source.value || target.value.startsWith(`${source.value}/`)) return err(failure("CONFLICT", `media/default: cannot move ${source.value} into itself`, { details: { collection: FOLDERS, field: "path", reason: "into-itself" } }));
    const targetExists = await rt.rows.folderExists(target.value);
    if (isErr(targetExists)) return targetExists;
    if (targetExists.value) return err(failure("CONFLICT", `media/default: folder ${target.value} already exists`, { details: { collection: FOLDERS, field: "path", reason: "exists" } }));
    const inSubtree = await rt.rows.subtreeItems(source.value);
    if (isErr(inSubtree)) return inSubtree;
    const found = await rt.removal.finishRemoving(inSubtree.value);
    if (isErr(found)) return found;
    const retarget = (folder: string): string => target.value + folder.slice(source.value.length);
    const live = found.value.filter(isLive);
    for (const item of live) {
      const free = await rt.locations.assertFreeLocation(keyFor(retarget(item.folder), item.filename), item.id);
      if (isErr(free)) return free;
    }
    for (const item of found.value) {
      const moved = await rt.removal.moveToFolder(item, retarget(item.folder));
      if (isErr(moved)) return moved;
    }
    const page = await db.findMany<{ id: string; path: string }>(FOLDERS, { path: source.value }, { limit: 1 });
    if (isErr(page)) return page;
    const rows = [...page.value.items];
    const nested = await rt.rows.eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", source.value, async (row) => {
      rows.push(row);
      return ok();
    });
    if (isErr(nested)) return nested;
    for (const row of rows) {
      const renamed = await db.updateOne(FOLDERS, row.id, { path: retarget(row.path) });
      if (isErr(renamed)) return renamed;
    }
    const folderReady = await rt.locations.ensureFolder(target.value);
    if (isErr(folderReady)) return folderReady;
    return ok({ folder: target.value, moved: live.length });
  };

  const folderItems: Media["folderItems"] = async (path, recursive) => {
    const clean = safeFolder(path);
    if (isErr(clean)) return clean;
    if (clean.value === "") return ok(null);
    const exists = await rt.rows.folderExists(clean.value);
    if (isErr(exists)) return exists;
    if (!exists.value) return ok(null);
    const inSubtree = await rt.rows.subtreeItems(clean.value);
    if (isErr(inSubtree)) return inSubtree;
    const found = inSubtree.value.filter(isLive);
    let subfolders = 0;
    const nested = await rt.rows.eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async () => {
      subfolders += 1;
      return ok();
    });
    if (isErr(nested)) return nested;
    if (!recursive && (found.length > 0 || subfolders > 0)) return err(failure("CONFLICT", `media/default: folder ${clean.value} is not empty`, { details: { collection: FOLDERS, field: "path", reason: "not-empty" } }));
    return ok({ path: clean.value, ids: found.map((i) => i.id) });
  };

  const removeFolder: Media["removeFolder"] = async (path) => {
    const clean = safeFolder(path);
    if (isErr(clean)) return clean;
    if (clean.value === "") return ok(null);
    const exists = await rt.rows.folderExists(clean.value);
    if (isErr(exists)) return exists;
    if (!exists.value) return ok(null);
    const found = await rt.rows.subtreeItems(clean.value);
    if (isErr(found)) return found;
    const ids: string[] = [];
    for (const item of found.value) {
      if (item.status === TRASHED) continue;
      const removed = await rt.removal.removeItem(item.id);
      if (isErr(removed)) return removed;
      ids.push(item.id);
    }
    const subfolderIds: string[] = [];
    const nested = await rt.rows.eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async (row) => {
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
  };

  return { folders, update, createFolder, renameFolder, folderItems, removeFolder };
}
