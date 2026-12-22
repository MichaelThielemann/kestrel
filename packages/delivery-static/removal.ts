import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { DeliveryError, PendingRemoval, StateRow, StatusRow } from "./types.ts";
import { LOST_RENDER, MARKABLE, PATH_CHANGE, ROW_PAGE, STATE, STATUS } from "./constants.ts";
import { filesKept, keyFor, transientOnly, withheldWithoutFiles } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createRemoval(rt: Runtime) {
  const { config, blobs, db, logger, now, claimTtlMs } = rt.env;
  const { dbFailure, pagedRows } = rt.base;

  const removeKeys = async (keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    for (const key of keys) {
      const removed = await blobs.remove(key);
      if (isErr(removed)) return err(transientOnly(removed.error, "blobstore@1"));
    }
    return ok();
  };
  const afterRemoval = async (path: string): Promise<Result<void, DeliveryError>> => {
    const recorded = await rt.changes.recordChange(PATH_CHANGE, [path]);
    const marked = await rt.marking.markOwners(path);
    if (isErr(recorded)) return recorded;
    return marked;
  };
  const legacyKeysFor = (path: string): Record<string, string> => Object.fromEntries(config.formats.map((format) => [format, keyFor(config.prefix, path, format)]));
  const underPath = (key: string, path: string): boolean => key.startsWith(keyFor(config.prefix, path, ""));

  const pathOwned = async (path: string, excludeId?: string): Promise<Result<boolean, DeliveryError>> => {
    const filter: Filter = excludeId === undefined ? { path, state: { in: MARKABLE } } : { path, state: { in: MARKABLE }, id: { ne: excludeId } };
    const owners = await db.count(STATUS, filter);
    if (isErr(owners)) return err(dbFailure(owners.error));
    if (owners.value > 0) return ok(true);
    const withheld = await db.findMany<StatusRow>(STATUS, { path, state: "withheld" }, { limit: ROW_PAGE });
    if (isErr(withheld)) return err(dbFailure(withheld.error));
    return ok(withheld.value.items.some((row) => row.id !== excludeId && filesKept(row)));
  };

  const keysUnderOwnPath = (row: Pick<StatusRow, "path" | "writtenKeys">): Record<string, string> | null => {
    const path = row.path;
    if (path === null || row.writtenKeys === null) return null;
    return Object.values(row.writtenKeys).some((key) => underPath(key, path)) ? row.writtenKeys : null;
  };
  const recordedKeys = (row: Pick<StatusRow, "path" | "writtenKeys" | "withheld">): Record<string, string> => (row.path === null || withheldWithoutFiles(row) ? {} : (keysUnderOwnPath(row) ?? legacyKeysFor(row.path)));

  const ownedKeys = async (row: Pick<StatusRow, "id" | "path" | "writtenKeys" | "withheld">): Promise<Record<string, string>> => {
    const path = row.path;
    if (path === null || withheldWithoutFiles(row)) return {};
    const own = keysUnderOwnPath(row);
    if (own !== null) return own;
    const derived = legacyKeysFor(path);
    const recorded = await db.updateMany<StatusRow>(STATUS, { id: row.id, path, writtenKeys: row.writtenKeys }, { writtenKeys: derived });
    if (isErr(recorded)) logger.error("delivery/static: could not record the keys derived for an output with no keys recorded under its own path, the next removal derives them again", { id: row.id, error: recorded.error.message });
    return derived;
  };

  const removeStaleKeys = async (path: string, keys: readonly string[], options: { excludeId?: string; recordChange?: boolean } = {}): Promise<Result<void, DeliveryError>> => {
    const scoped = keys.filter((key) => underPath(key, path));
    if (scoped.length === 0) return ok();
    const owned = await pathOwned(path, options.excludeId);
    if (isErr(owned)) return owned;
    if (owned.value) return ok();
    return options.recordChange === false ? removeKeys(scoped) : removeFiles(path, scoped);
  };

  const removeFiles = async (path: string, keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    const removed = await removeKeys(keys);
    if (isErr(removed)) return removed;
    return afterRemoval(path);
  };

  const pendingOf = (row: Pick<StatusRow, "pendingRemoval">): PendingRemoval[] | null => (row.pendingRemoval === undefined || row.pendingRemoval === null || row.pendingRemoval.length === 0 ? null : row.pendingRemoval);

  const leftBehind = (path: string, keys: readonly string[], own: boolean): PendingRemoval[] => {
    const scoped = keys.filter((key) => underPath(key, path));
    return scoped.length === 0 ? [] : [{ path, keys: scoped, own }];
  };

  const removePending = async (rowId: string, rowPath: string | null, entries: readonly PendingRemoval[], kept: Record<string, string> | null): Promise<Array<{ entry: PendingRemoval; error: DeliveryError }>> => {
    const keep = new Set(Object.values(kept ?? {}));
    const failed: Array<{ entry: PendingRemoval; error: DeliveryError }> = [];
    for (const entry of entries) {
      const keys = entry.keys.filter((key) => !keep.has(key));
      const removed = entry.own || entry.path === rowPath ? await removeStaleKeys(entry.path, keys, { excludeId: rowId, recordChange: false }) : await removeStaleKeys(entry.path, keys);
      if (isErr(removed)) failed.push({ entry, error: removed.error });
    }
    return failed;
  };

  const resumeRowRemovals = async (at: number): Promise<Result<void, DeliveryError>> =>
    pagedRows({ pendingRemoval: { ne: null }, updatedAt: { lte: at - claimTtlMs } }, async (rows) => {
      for (const row of rows) {
        const entries = pendingOf(row);
        if (entries === null) continue;
        const served = row.state !== "deleted";
        const failed = await removePending(row.id, served ? row.path : null, entries, served ? row.writtenKeys : null);
        for (const { entry, error } of failed) logger.error("delivery/static: could not remove the files an output left, the next recovery pass tries again", { type: row.type, docId: row.docId, locale: row.locale, path: entry.path, error: error.message });
        if (failed.length > 0) continue;
        const cleared = await db.updateMany<StatusRow>(STATUS, { id: row.id, version: row.version }, { pendingRemoval: null });
        if (isErr(cleared)) logger.error("delivery/static: could not record that the files an output left are removed, the next recovery pass removes them again", { id: row.id, error: cleared.error.message });
      }
      return ok();
    });

  const recordLostRender = async (renderId: string, path: string, keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    const created = await db.createOne<StateRow>(STATE, { id: `${LOST_RENDER}${renderId}`, value: JSON.stringify({ path, keys }), seq: null, updatedAt: now() });
    return isErr(created) && created.error.code !== "CONFLICT" ? err(dbFailure(created.error)) : ok();
  };

  const parseLostRender = (value: string | null): { path: string; keys: string[] } | null => {
    if (value === null) return null;
    try {
      const parsed: unknown = JSON.parse(value);
      if (!isRecord(parsed) || typeof parsed.path !== "string" || !Array.isArray(parsed.keys) || !parsed.keys.every((key) => typeof key === "string")) return null;
      return { path: parsed.path, keys: parsed.keys };
    } catch {
      return null;
    }
  };

  const resumeLostRenders = async (at: number): Promise<Result<void, DeliveryError>> => {
    for (let offset = 0; ; ) {
      const page = await db.findMany<StateRow>(STATE, { id: { like: `${LOST_RENDER}%` }, updatedAt: { lte: at - claimTtlMs } }, { sort: { id: "asc" }, limit: ROW_PAGE, offset });
      if (isErr(page)) return err(dbFailure(page.error));
      let kept = 0;
      for (const row of page.value.items) {
        const entry = parseLostRender(row.value);
        const removed = entry === null ? ok() : await removeStaleKeys(entry.path, entry.keys);
        if (isErr(removed)) {
          logger.error("delivery/static: could not remove the files of a render that lost, the next recovery pass tries again", { path: entry?.path, error: removed.error.message });
          kept += 1;
          continue;
        }
        const cleared = await db.deleteMany(STATE, { id: row.id });
        if (isErr(cleared)) {
          logger.error("delivery/static: could not record that the files of a render that lost are removed, the next recovery pass removes them again", { id: row.id, error: cleared.error.message });
          kept += 1;
        }
      }
      if (page.value.items.length < ROW_PAGE) return ok();
      offset += kept;
    }
  };

  const resumePending = async (at: number): Promise<Result<void, DeliveryError>> => {
    const rows = await resumeRowRemovals(at);
    if (isErr(rows)) return rows;
    return resumeLostRenders(at);
  };

  return { removeKeys, afterRemoval, legacyKeysFor, underPath, pathOwned, keysUnderOwnPath, recordedKeys, ownedKeys, removeStaleKeys, removeFiles, pendingOf, leftBehind, removePending, recordLostRender, resumePending };
}
