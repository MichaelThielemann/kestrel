import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { hashOfStored } from "./encoding.ts";
import type { DeliveryError, PendingRemoval, StatusRow } from "./types.ts";
import { COPY_SUFFIX, MARKABLE, PATH_CHANGE, ROW_PAGE, STATUS, UNPUBLISH_TRIES } from "./constants.ts";
import { filesKept, hashesOf, keyFor, transient, withheldWithoutFiles } from "./helpers.ts";
import { adoption, storeFailure } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";

/** Files the store did not remove, and why. */
export interface RefusedRemoval {
  entry: PendingRemoval;
  error: DeliveryError;
}

interface OwnFiles {
  kept: Record<string, string>;
  hashes: Record<string, string[]>;
  foreign: Record<string, string>;
  unknown: string[];
}

/** The rows of the pages at one address: those delivered there, and those redirected from it that keep their files. */
export interface PathOwners {
  serving: StatusRow[];
  keeping: StatusRow[];
}

export function createRemoval(rt: Runtime) {
  const { config, blobs, db, logger } = rt.env;
  const { dbFailure, maskEarlierError } = rt.base;

  const keptChanging = (path: string): DeliveryError =>
    transient(
      `delivery/static: the pages delivered at ${path} kept changing while a file another page stored there had to go; the removal is repeated`,
    );

  const isMissing = async (key: string): Promise<boolean> => {
    try {
      const found = await blobs.get(key);
      return isErr(found) ? found.error.code === "NOT_FOUND" : found.value === null;
    } catch {
      return false;
    }
  };

  const removeKey = async (key: string): Promise<Result<void, DeliveryError>> => {
    const refused = async (cause: unknown): Promise<Result<void, DeliveryError>> =>
      (await isMissing(key))
        ? ok()
        : err(storeFailure("could not delete a stored file", `delete ${JSON.stringify(key)}`, cause));
    try {
      const removed = await blobs.remove(key);
      return isErr(removed) && removed.error.code !== "NOT_FOUND" ? await refused(removed.error) : ok();
    } catch (error) {
      return refused(error);
    }
  };

  const removeKeys = async (keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    let first: Result<void, DeliveryError> = ok();
    for (const key of keys) {
      const removed = await removeKey(key);
      if (isErr(removed) && !isErr(first)) first = removed;
    }
    return first;
  };
  const afterRemoval = async (path: string): Promise<Result<void, DeliveryError>> => {
    const recorded = await rt.changes.recordChange(PATH_CHANGE, [path]);
    const marked = await rt.marking.markOwners(path);
    if (isErr(recorded)) return recorded;
    return marked;
  };
  const legacyKeysFor = (path: string): Record<string, string> =>
    Object.fromEntries(config.formats.map((format) => [format, keyFor(config.prefix, path, format)]));
  const underPath = (key: string, path: string): boolean => key.startsWith(keyFor(config.prefix, path, ""));

  const pathOwned = async (path: string, excludeId?: string): Promise<Result<boolean, DeliveryError>> => {
    const filter: Filter =
      excludeId === undefined
        ? { path, state: { in: MARKABLE } }
        : { path, state: { in: MARKABLE }, id: { ne: excludeId } };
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
  const recordedKeys = (row: Pick<StatusRow, "path" | "writtenKeys" | "withheld">): Record<string, string> => {
    if (row.path === null) return row.writtenKeys ?? {};
    return withheldWithoutFiles(row) ? {} : (keysUnderOwnPath(row) ?? legacyKeysFor(row.path));
  };

  const ownedKeys = async (
    row: Pick<StatusRow, "id" | "path" | "writtenKeys" | "withheld">,
  ): Promise<Record<string, string>> => {
    const path = row.path;
    if (path === null || withheldWithoutFiles(row)) return {};
    const own = keysUnderOwnPath(row);
    if (own !== null) return own;
    const derived = legacyKeysFor(path);
    const recorded = await db.updateMany<StatusRow>(
      STATUS,
      { id: row.id, path, writtenKeys: row.writtenKeys },
      { writtenKeys: derived },
    );
    if (isErr(recorded))
      logger.error(
        "delivery/static: could not record the keys derived for an output with no keys recorded under its own path, the next removal derives them again",
        { id: row.id, ...errorData(recorded.error) },
      );
    return derived;
  };

  const ownersOf = async (path: string, excludeId?: string): Promise<Result<PathOwners, DeliveryError>> => {
    const rows = await db.findMany<StatusRow>(
      STATUS,
      { path, state: { in: [...MARKABLE, "withheld"] } },
      { limit: ROW_PAGE },
    );
    if (isErr(rows)) return err(dbFailure(rows.error));
    const others = rows.value.items.filter((row) => row.id !== excludeId);
    return ok({
      serving: others.filter((row) => row.state !== "withheld"),
      keeping: others.filter((row) => row.state === "withheld" && filesKept(row)),
    });
  };

  const storedHash = async (key: string): Promise<Result<string | null, DeliveryError>> => {
    try {
      const stored = await hashOfStored(blobs, key, key.endsWith(COPY_SUFFIX));
      return isErr(stored)
        ? err(storeFailure("could not read a stored file", `read ${JSON.stringify(key)}`, stored.error))
        : stored;
    } catch (error) {
      return err(storeFailure("could not read a stored file", `read ${JSON.stringify(key)}`, error));
    }
  };

  const holding = async (hashes: Record<string, string>): Promise<Result<string[], DeliveryError>> => {
    const held: string[] = [];
    for (const [key, hash] of Object.entries(hashes)) {
      const stored = await storedHash(key);
      if (isErr(stored)) return stored;
      if (stored.value === hash) held.push(key);
    }
    return ok(held);
  };

  const ownFiles = async (row: StatusRow): Promise<Result<OwnFiles, DeliveryError>> => {
    const own: OwnFiles = { kept: {}, hashes: {}, foreign: {}, unknown: [] };
    const hashes = hashesOf(row);
    for (const [format, key] of Object.entries(recordedKeys(row))) {
      const stored = await storedHash(key);
      if (isErr(stored)) return stored;
      if (stored.value === null) continue;
      const known = hashes?.[key];
      if (known === undefined) own.unknown.push(key);
      else if (!known.includes(stored.value)) {
        own.foreign[key] = stored.value;
        continue;
      }
      own.kept[format] = key;
      own.hashes[key] = [stored.value];
    }
    return ok(own);
  };

  const recordHashes = async (
    row: StatusRow,
    hashes: Record<string, string[]>,
  ): Promise<Result<boolean, DeliveryError>> => {
    const masked = await maskEarlierError(row);
    if (isErr(masked)) return masked;
    const version = (row.version ?? 0) + 1;
    const updated = await db.updateMany<StatusRow>(
      STATUS,
      { id: row.id, version: row.version },
      { ...adoption(row), writtenHashes: { ...hashesOf(row), ...hashes }, version, sourceRowVersion: version },
    );
    return isErr(updated) ? err(dbFailure(updated.error)) : ok(updated.value === 1);
  };

  const disown = async (
    rows: readonly StatusRow[],
    keys: readonly string[],
    isOthers: (row: StatusRow, key: string, stored: string) => boolean,
  ): Promise<Result<boolean, DeliveryError>> => {
    for (const row of rows) {
      const lost: string[] = [];
      for (const key of keys) {
        const known = hashesOf(row)?.[key];
        if (known?.length === 0) continue;
        const stored = await storedHash(key);
        if (isErr(stored)) return stored;
        if (stored.value !== null && known?.includes(stored.value) !== true && isOthers(row, key, stored.value))
          lost.push(key);
      }
      if (lost.length === 0) continue;
      const recorded = await recordHashes(row, Object.fromEntries(lost.map((key) => [key, []])));
      if (isErr(recorded) || !recorded.value) return recorded;
    }
    return ok(true);
  };

  const dropClaims = async (
    rows: readonly StatusRow[],
    keys: readonly string[],
  ): Promise<Result<void, DeliveryError>> => {
    for (const row of rows) {
      const kept = Object.fromEntries(Object.entries(row.writtenKeys ?? {}).filter(([, key]) => !keys.includes(key)));
      if (Object.keys(kept).length === Object.keys(row.writtenKeys ?? {}).length) continue;
      const updated = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, version: row.version, state: "withheld" },
        { writtenKeys: kept },
      );
      if (isErr(updated)) return err(dbFailure(updated.error));
    }
    return ok();
  };

  const claimedKeys = async (
    rows: readonly StatusRow[],
    keys: readonly string[],
  ): Promise<Result<Set<string>, DeliveryError>> => {
    const claimed = new Set<string>();
    for (const row of rows) {
      const lost: string[] = [];
      for (const key of Object.values(row.writtenKeys ?? {})) {
        if (!keys.includes(key)) continue;
        const known = hashesOf(row)?.[key];
        const stored = await storedHash(key);
        if (isErr(stored)) return stored;
        if (known === undefined || (stored.value !== null && known.includes(stored.value))) claimed.add(key);
        else lost.push(key);
      }
      const dropped = await dropClaims([row], lost);
      if (isErr(dropped)) return dropped;
    }
    return ok(claimed);
  };

  const holdsAllOwn = async (row: StatusRow): Promise<Result<boolean, DeliveryError>> => {
    const keys = Object.values(row.writtenKeys ?? {});
    for (const key of keys) {
      const stored = await storedHash(key);
      if (isErr(stored)) return stored;
      if (stored.value === null || hashesOf(row)?.[key]?.includes(stored.value) !== true) return ok(false);
    }
    return ok(keys.length > 0);
  };

  const removeStaleKeys = async (
    path: string,
    keys: readonly string[],
    options: { excludeId?: string; recordChange?: boolean; hashed?: boolean; expected?: Record<string, string> } = {},
  ): Promise<Result<void, DeliveryError>> => {
    const scoped = keys.filter((key) => underPath(key, path));
    const present =
      options.expected === undefined
        ? ok(scoped)
        : await holding(Object.fromEntries(Object.entries(options.expected).filter(([key]) => scoped.includes(key))));
    if (isErr(present)) return present;
    if (present.value.length === 0) return ok();
    let owners = await ownersOf(path, options.excludeId);
    for (let tries = 1; !isErr(owners) && owners.value.serving.length > 0; tries++) {
      for (const row of options.recordChange === false ? [] : owners.value.serving) {
        const intact = await holdsAllOwn(row);
        if (isErr(intact)) return intact;
        if (intact.value) return ok();
      }
      const disowned = await disown(
        owners.value.serving,
        present.value,
        (row, key) => options.hashed === true || hashesOf(row)?.[key] !== undefined,
      );
      if (isErr(disowned)) return disowned;
      if (disowned.value) return options.recordChange === false ? ok() : afterRemoval(path);
      if (tries === UNPUBLISH_TRIES) return err(keptChanging(path));
      owners = await ownersOf(path, options.excludeId);
    }
    if (isErr(owners)) return owners;
    const claimed = await claimedKeys(owners.value.keeping, present.value);
    if (isErr(claimed)) return claimed;
    const left = present.value.filter((key) => !claimed.value.has(key));
    if (left.length === 0) return ok();
    return options.recordChange === false ? removeKeys(left) : removeFiles(path, left);
  };

  const removeFiles = async (path: string, keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    const removed = await removeKeys(keys);
    const settled = await afterRemoval(path);
    return isErr(removed) ? removed : settled;
  };

  const leftBehind = (
    path: string,
    keys: readonly string[],
    more: Omit<PendingRemoval, "path" | "keys">,
  ): PendingRemoval[] => {
    const scoped = keys.filter((key) => underPath(key, path));
    return scoped.length === 0 ? [] : [{ path, keys: scoped, ...more }];
  };

  const removePending = async (
    row: Pick<StatusRow, "id" | "state" | "path">,
    entries: readonly PendingRemoval[],
    kept: Record<string, string> | null,
    hashed: readonly PendingRemoval[] = [],
  ): Promise<RefusedRemoval[]> => {
    const keep = new Set(Object.values(kept ?? {}));
    const failed: RefusedRemoval[] = [];
    for (const entry of entries) {
      const keys = entry.keys.filter((key) => !keep.has(key));
      const { expected } = entry;
      const known = entry.hashed === true || hashed.includes(entry);
      const fail = (error: DeliveryError): void =>
        void failed.push({ entry: known ? { ...entry, hashed: true } : entry, error });
      const how = { hashed: known, ...(expected === undefined ? {} : { expected }) };
      const atOwnPath = entry.own || (entry.path === row.path && expected === undefined);
      try {
        const removed = await removeStaleKeys(
          entry.path,
          keys,
          atOwnPath ? { ...how, excludeId: row.id, recordChange: !MARKABLE.includes(row.state) } : how,
        );
        if (isErr(removed)) fail(removed.error);
      } catch (error) {
        fail(transient("delivery/static: could not find out whether files that have to go are still in use", error));
      }
    }
    return failed;
  };

  return {
    removeKeys,
    afterRemoval,
    legacyKeysFor,
    underPath,
    pathOwned,
    keysUnderOwnPath,
    recordedKeys,
    ownedKeys,
    removeStaleKeys,
    removeFiles,
    leftBehind,
    removePending,
    ownFiles,
    storedHash,
    holding,
    ownersOf,
    recordHashes,
    disown,
    dropClaims,
    keptChanging,
  };
}
