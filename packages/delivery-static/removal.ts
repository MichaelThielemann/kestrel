import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { hashOfStored } from "./encoding.ts";
import type { DeliveryError, PendingRemoval, RenderUpload, StateRow, StatusRow } from "./types.ts";
import { COPY_SUFFIX, LOST_RENDER, MARKABLE, PATH_CHANGE, ROW_PAGE, STATE, STATUS } from "./constants.ts";
import { filesKept, hashesOf, keyFor, transient, withheldWithoutFiles } from "./helpers.ts";
import { adoption, dueOf, pendingOf, storeFailure } from "./leftfiles.ts";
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

export function createRemoval(rt: Runtime) {
  const { config, blobs, db, logger, now, claimTtlMs } = rt.env;
  const { dbFailure, maskEarlierError, pagedRows } = rt.base;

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

  const ownersOf = async (
    path: string,
    excludeId?: string,
  ): Promise<Result<{ serving: StatusRow[]; keeping: StatusRow[] }, DeliveryError>> => {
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

  const disown = async (rows: readonly StatusRow[], keys: readonly string[]): Promise<Result<void, DeliveryError>> => {
    for (const row of rows) {
      const hashes = hashesOf(row);
      const unknown = keys.filter((key) => hashes?.[key] === undefined);
      if (unknown.length === 0) continue;
      const masked = await maskEarlierError(row);
      if (isErr(masked)) return masked;
      const updated = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, version: row.version },
        { ...adoption(row), writtenHashes: { ...hashes, ...Object.fromEntries(unknown.map((key) => [key, []])) } },
      );
      if (isErr(updated)) return err(dbFailure(updated.error));
    }
    return ok();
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
    const owners = await ownersOf(path, options.excludeId);
    if (isErr(owners)) return owners;
    if (owners.value.serving.length > 0) {
      for (const row of options.recordChange === false ? [] : owners.value.serving) {
        const intact = await holdsAllOwn(row);
        if (isErr(intact)) return intact;
        if (intact.value) return ok();
      }
      const disowned = options.hashed === true ? await disown(owners.value.serving, present.value) : ok();
      if (isErr(disowned)) return disowned;
      return options.recordChange === false ? ok() : afterRemoval(path);
    }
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

  const noteUpload = async (renderId: string, upload: RenderUpload): Promise<Result<void, DeliveryError>> => {
    const created = await db.createOne<StateRow>(STATE, {
      id: `${LOST_RENDER}${renderId}`,
      value: JSON.stringify(upload),
      seq: null,
      updatedAt: now(),
    });
    return isErr(created) && created.error.code !== "CONFLICT" ? err(dbFailure(created.error)) : ok();
  };

  const dropUpload = async (renderId: string): Promise<void> => {
    const dropped = await db.deleteMany(STATE, { id: `${LOST_RENDER}${renderId}` });
    if (isErr(dropped))
      logger.error("delivery/static: could not drop the note of a finished upload, a later recovery pass settles it", {
        id: `${LOST_RENDER}${renderId}`,
        ...errorData(dropped.error),
      });
  };

  const settleUpload = async (upload: RenderUpload): Promise<Result<{ complete: boolean }, DeliveryError>> => {
    const { path, hashes } = upload;
    const noted = Object.fromEntries(
      upload.keys
        .filter((key) => underPath(key, path) && hashes[key] !== undefined)
        .map((key) => [key, hashes[key] ?? ""]),
    );
    const held = await holding(noted);
    if (isErr(held)) return held;
    const settled = held.value.length === 0 ? ok() : await settleHeld(upload, held.value);
    return isErr(settled) ? settled : ok({ complete: held.value.length === Object.keys(noted).length });
  };

  const staysAt = async (path: string): Promise<Result<(key: string, hash?: string) => boolean, DeliveryError>> => {
    const entries: PendingRemoval[] = [];
    const walked = await pagedRows({ removeAt: { ne: null } }, (rows) => {
      for (const row of rows)
        entries.push(...dueOf(pendingOf(row) ?? [], now()).waiting.filter((entry) => entry.path === path));
      return ok();
    });
    if (isErr(walked)) return walked;
    return ok((key, hash) =>
      entries.some(
        ({ keys, expected }) =>
          keys.includes(key) && (hash === undefined || expected === undefined || expected[key] === hash),
      ),
    );
  };

  const settleHeld = async (
    { path, output, hashes }: RenderUpload,
    held: readonly string[],
  ): Promise<Result<void, DeliveryError>> => {
    const isOwn = (row: StatusRow): boolean =>
      row.type === output.type && row.docId === output.docId && row.locale === output.locale;
    const holdsOwn = (row: StatusRow, key: string): boolean =>
      hashesOf(row)?.[key]?.includes(hashes[key] ?? "") === true;
    const owners = await ownersOf(path);
    if (isErr(owners)) return owners;
    const { serving, keeping } = owners.value;
    const others = [...serving, ...keeping].filter((row) => !isOwn(row));
    const warn = (what: string): void => {
      const pages = others.map((row) => `${row.type}/${row.docId}${row.locale === "" ? "" : `/${row.locale}`}`);
      const late = `${output.type}/${output.docId}${output.locale === "" ? "" : `/${output.locale}`}`;
      logWarn(
        logger,
        `delivery/static: a render of ${late} ended after the page had left ${path}, where ${pages.join(", ")} is delivered; ${what}`,
        { path, late, delivered: pages },
      );
    };
    if (serving.length > 0) {
      if (serving.some((row) => held.every((key) => holdsOwn(row, key)))) return ok();
      const disowned = await disown(
        serving.filter((row) => !isOwn(row)),
        held,
      );
      if (isErr(disowned)) return disowned;
      if (others.length > 0) warn("that page is rendered again, because the late render replaced its file");
      return afterRemoval(path);
    }
    const stays = await staysAt(path);
    if (isErr(stays)) return stays;
    const foreign = held.filter((key) => !keeping.some((row) => holdsOwn(row, key)) && !stays.value(key, hashes[key]));
    if (foreign.length === 0) return ok();
    const claims = await dropClaims(keeping, foreign);
    if (isErr(claims)) return claims;
    const removed = await removeFiles(path, foreign);
    if (!isErr(removed) && others.length > 0)
      warn("that address is redirected and kept its files, which the late render had replaced, so they are removed");
    return removed;
  };

  const parseUpload = (value: string | null): RenderUpload | { path: string; keys: string[] } | null => {
    if (value === null) return null;
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        !isRecord(parsed) ||
        typeof parsed.path !== "string" ||
        !Array.isArray(parsed.keys) ||
        !parsed.keys.every((key) => typeof key === "string")
      )
        return null;
      const { path, keys, hashes, output } = parsed;
      if (
        !isRecord(hashes) ||
        !isRecord(output) ||
        typeof output.type !== "string" ||
        typeof output.docId !== "string" ||
        typeof output.locale !== "string"
      )
        return { path, keys };
      return {
        path,
        keys,
        hashes: Object.fromEntries(
          Object.entries(hashes).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        ),
        output: { type: output.type, docId: output.docId, locale: output.locale },
      };
    } catch {
      return null;
    }
  };

  const settleNote = async (
    note: RenderUpload | { path: string; keys: string[] },
  ): Promise<Result<{ complete: boolean }, DeliveryError>> => {
    if ("output" in note) return settleUpload(note);
    const stays = await staysAt(note.path);
    if (isErr(stays)) return stays;
    const removed = await removeStaleKeys(
      note.path,
      note.keys.filter((key) => !stays.value(key)),
    );
    return isErr(removed) ? removed : ok({ complete: true });
  };

  const resumeLostRenders = async (at: number): Promise<Result<void, DeliveryError>> => {
    const walked = await eachPage<StateRow>(
      db,
      STATE,
      { filter: { updatedAt: { lte: rt.retries.abandonedBefore(at) } }, pageSize: ROW_PAGE, from: LOST_RENDER },
      async (rows) => {
        for (const row of rows) {
          if (!row.id.startsWith(LOST_RENDER)) return ok("stop");
          const entry = parseUpload(row.value);
          const old = row.updatedAt === null || row.updatedAt <= at - claimTtlMs;
          const settled = entry === null ? ok({ complete: true }) : await settleNote(entry);
          if (isErr(settled)) {
            logger.error(
              "delivery/static: could not remove the files of a render that lost, the next recovery pass tries again",
              { path: entry?.path, ...errorData(settled.error) },
            );
            if (entry !== null && "output" in entry) await rt.retries.noteLate(entry, settled.error);
          }
          const looked = entry !== null && "output" in entry ? await rt.servedat.lookAgain(entry.output) : ok();
          if (isErr(looked))
            logger.error(
              "delivery/static: could not look again for the pages that link to a page, the next recovery pass tries again",
              { path: entry?.path, ...errorData(looked.error) },
            );
          if (isErr(settled) || isErr(looked) || (!settled.value.complete && !old)) continue;
          const cleared = await db.deleteMany(STATE, { id: row.id });
          if (isErr(cleared))
            logger.error(
              "delivery/static: could not record that the files of a render that lost are removed, the next recovery pass removes them again",
              { id: row.id, ...errorData(cleared.error) },
            );
        }
        return ok();
      },
    );
    return isErr(walked) ? err(dbFailure(walked.error)) : ok();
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
    noteUpload,
    dropUpload,
    settleUpload,
    resumeLostRenders,
  };
}
