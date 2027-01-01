import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { DeliveryError, StateRow } from "./types.ts";
import { ORPHANS, ORPHAN_CANDIDATES, ORPHAN_SCAN, ORPHAN_SCAN_PATHS, SITE_FILES, STATE, STATUS } from "./constants.ts";
import { pageFileOf, reservedMatch, transientOnly, withheldWithoutFiles } from "./helpers.ts";
import { pendingOf } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";

export function createOrphans(rt: Runtime) {
  const {
    config,
    blobs,
    db,
    logger,
    now,
    dependencies,
    claimTtlMs,
    deliveredTypes,
    deliveredLocales,
    uploadedAssets,
    state,
  } = rt.env;
  const { dbFailure, pagedRows, eachEntries, writeState } = rt.base;

  const publishedWithoutRow = async (
    state: Filter[string],
    except?: Filter,
  ): Promise<Result<boolean, DeliveryError>> => {
    for (const type of deliveredTypes) {
      for (const locale of deliveredLocales) {
        let missing = false;
        const walked = await eachEntries(
          type,
          { filter: rt.exportfiles.filterFor(type), ...(locale === "" ? {} : { locale }) },
          async (entries) => {
            if (entries.length === 0) return ok();
            const those = { type, locale, docId: { in: entries.map((d) => d.id) } };
            const live = await db.count(STATUS, { ...those, state });
            if (isErr(live)) return err(dbFailure(live.error));
            const left = except === undefined ? ok(0) : await db.count(STATUS, { ...those, ...except });
            if (isErr(left)) return err(dbFailure(left.error));
            missing = live.value - left.value < entries.length;
            return ok(missing ? "stop" : undefined);
          },
        );
        if (isErr(walked)) return walked;
        if (missing) return ok(true);
      }
    }
    return ok(false);
  };

  const otherSitesIn = (keys: Iterable<string>): string[] => {
    const sites: string[] = [];
    for (const key of keys) {
      const parts = key.slice(config.prefix.length).split("/");
      if (parts.length > 1 && SITE_FILES.has(parts.pop() ?? "")) sites.push(`/${parts.join("/")}`);
    }
    return sites;
  };

  const findOrphans = async (): Promise<
    Result<{ orphans: Map<string, string[]>; ownedPaths: number }, DeliveryError>
  > => {
    const listed = await blobs.list(config.prefix);
    if (isErr(listed)) return err(transientOnly(listed.error, "blobstore@1"));
    const owned = new Set<string>();
    const ownedPaths = new Set<string>();
    const extensions = new Set<string>(config.formats);
    const walked = await pagedRows({}, (rows) => {
      for (const row of rows) {
        for (const key of (pendingOf(row) ?? []).flatMap(({ keys }) => keys)) owned.add(key);
        for (const key of Object.values(row.writtenKeys ?? {})) {
          owned.add(key);
          const written = pageFileOf(config.prefix, key);
          if (written !== null) extensions.add(written.extension);
        }
        if (row.path === null || withheldWithoutFiles(row)) continue;
        ownedPaths.add(row.path);
        for (const key of Object.values(rt.removal.legacyKeysFor(row.path))) owned.add(key);
      }
      return ok();
    });
    if (isErr(walked)) return walked;
    const otherSites = otherSitesIn(listed.value.map((entry) => entry.key));
    const orphans = new Map<string, string[]>();
    for (const { key } of listed.value) {
      const file = pageFileOf(config.prefix, key);
      if (
        file === null ||
        file.path === "/" ||
        !extensions.has(file.extension) ||
        owned.has(key) ||
        uploadedAssets.has(key) ||
        ownedPaths.has(file.path)
      )
        continue;
      if (
        reservedMatch(file.path, config.reservedPaths) !== undefined ||
        reservedMatch(file.path, otherSites) !== undefined
      )
        continue;
      orphans.set(file.path, [...(orphans.get(file.path) ?? []), key]);
    }
    return ok({ orphans, ownedPaths: ownedPaths.size });
  };

  const readCandidates = async (): Promise<Result<{ at: number; paths: Set<string> } | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: ORPHAN_CANDIDATES });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || typeof parsed.at !== "number" || !Array.isArray(parsed.paths)) return ok(null);
      return ok({ at: parsed.at, paths: new Set(parsed.paths.filter((p): p is string => typeof p === "string")) });
    } catch {
      return ok(null);
    }
  };

  const recordOrphansDone = async (value: Record<string, unknown>): Promise<Result<void, DeliveryError>> => {
    const recorded = await writeState(ORPHANS, JSON.stringify({ at: now(), ...value }));
    if (isErr(recorded)) return recorded;
    state.orphansDone = true;
    const cleared = await db.deleteMany(STATE, { id: ORPHAN_CANDIDATES });
    if (isErr(cleared))
      logger.error(
        "delivery/static: could not remove the candidates of the finished orphan removal, they are never read again",
        errorData(cleared.error),
      );
    return ok();
  };

  const waitReason = async (guardRemoval: boolean): Promise<Result<string | null, DeliveryError>> => {
    if (!state.buildChecked) return ok("delivery.checkBuild has not run in this process yet");
    for (const filter of [
      { staleToken: { ne: null }, staleAttempts: { lt: dependencies.maxAttempts } },
      { claimedBy: { ne: null } },
    ]) {
      const busy = await db.count(STATUS, filter);
      if (isErr(busy)) return err(dbFailure(busy.error));
      if (busy.value > 0) return ok("outputs wait for a re-render");
    }
    if (state.rendersInFlight > 0) return ok("outputs wait for a re-render");
    if (!guardRemoval) return ok(null);
    const live = await db.count(STATUS, { state: "live" });
    if (isErr(live)) return err(dbFailure(live.error));
    if (live.value === 0) return ok("no output is live");
    const missing = await publishedWithoutRow({ in: ["live", "withheld"] });
    if (isErr(missing)) return missing;
    return ok(missing.value ? "a published document has no live output" : null);
  };

  const readScan = async (): Promise<Result<{ at: number; count: number } | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: ORPHAN_SCAN });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || typeof parsed.at !== "number" || typeof parsed.count !== "number") return ok(null);
      return ok({ at: parsed.at, count: parsed.count });
    } catch {
      return ok(null);
    }
  };

  const scanOrphans = async (): Promise<Result<void, DeliveryError>> => {
    const { orphanScanSeconds } = config;
    if (orphanScanSeconds === null || state.stopping || !state.orphansDone || !config.prefix.endsWith("/")) return ok();
    const last = await readScan();
    if (isErr(last)) return last;
    if (last.value !== null && now() - last.value.at < orphanScanSeconds * 1000) return ok();
    const startedBefore = state.renderStarts;
    const reason = await waitReason(false);
    if (isErr(reason)) return reason;
    if (reason.value !== null) return ok();
    const found = await findOrphans();
    if (isErr(found)) return found;
    if (state.renderStarts !== startedBefore || state.rendersInFlight > 0) return ok();
    const paths = [...found.value.orphans.keys()];
    const recorded = await writeState(ORPHAN_SCAN, JSON.stringify({ at: now(), count: paths.length }));
    if (isErr(recorded)) return recorded;
    if (paths.length > 0) {
      logWarn(
        logger,
        `delivery/static: ${paths.length} page output paths under the prefix have no status row, so no page updates or removes their files, which stay online`,
        {
          code: "orphaned-files",
          count: paths.length,
          paths: paths.slice(0, ORPHAN_SCAN_PATHS),
          hint: "delete the listed files that no page should serve",
        },
      );
    }
    return ok();
  };

  const removeOrphans = async (): Promise<Result<number, DeliveryError>> => {
    const startedBefore = state.renderStarts;
    if (state.orphansDone || state.stopping) return ok(0);
    if (!config.prefix.endsWith("/")) {
      logger.info(
        "delivery/static: the one-time removal of orphaned output files does not run with a prefix that does not end in /",
      );
      state.orphansDone = true;
      return ok(0);
    }
    const done = await db.findOne<StateRow>(STATE, { id: ORPHANS });
    if (isErr(done)) return err(dbFailure(done.error));
    if (done.value !== null) {
      state.orphansDone = true;
      return ok(0);
    }
    const skip = (reason: string): Result<number, DeliveryError> => {
      if (!state.orphansSkipLogged)
        logger.info(`delivery/static: the one-time removal of orphaned output files waits: ${reason}`);
      state.orphansSkipLogged = true;
      return ok(0);
    };
    const interrupted = (): boolean => state.renderStarts !== startedBefore || state.rendersInFlight > 0;
    const reason = await waitReason(true);
    if (isErr(reason)) return reason;
    if (reason.value !== null) return skip(reason.value);
    const found = await findOrphans();
    if (isErr(found)) return found;
    const { orphans, ownedPaths } = found.value;
    if (interrupted()) return skip("a page was published while the files were compared");
    if (orphans.size > ownedPaths) {
      logWarn(
        logger,
        `delivery/static: the one-time removal of orphaned output files found ${orphans.size} paths no status row has, more than the ${ownedPaths} paths status rows own, so it removes nothing; remove files that no page serves by hand`,
      );
      const gaveUp = await recordOrphansDone({ removed: 0, unowned: orphans.size });
      return isErr(gaveUp) ? gaveUp : ok(0);
    }
    if (orphans.size === 0) {
      const none = await recordOrphansDone({ removed: 0 });
      return isErr(none) ? none : ok(0);
    }
    const candidates = await readCandidates();
    if (isErr(candidates)) return candidates;
    if (candidates.value === null) {
      const noted = await writeState(ORPHAN_CANDIDATES, JSON.stringify({ at: now(), paths: [...orphans.keys()] }));
      if (isErr(noted)) return noted;
      logger.info(
        `delivery/static: the one-time removal of orphaned output files found ${orphans.size} paths no status row has, and removes those a recovery pass at least claimTtlSeconds later still finds unowned`,
      );
      return ok(0);
    }
    if (now() - candidates.value.at < claimTtlMs) return ok(0);
    let removed = 0;
    for (const [path, keys] of orphans) {
      if (!candidates.value.paths.has(path)) continue;
      if (state.stopping || interrupted()) return ok(removed);
      const owned = await rt.removal.pathOwned(path);
      if (isErr(owned)) return owned;
      if (owned.value) continue;
      let gone = 0;
      let failed: DeliveryError | null = null;
      for (const key of keys) {
        if (state.stopping || interrupted()) break;
        const out = await rt.removal.removeKeys([key]);
        if (isErr(out)) {
          failed = out.error;
          break;
        }
        logger.info("delivery/static: removed an orphaned output file no status row owns", { path, key });
        gone += 1;
      }
      removed += gone;
      if (gone > 0) {
        const settledOwners = await rt.removal.afterRemoval(path);
        if (isErr(settledOwners)) return settledOwners;
      }
      if (failed !== null) {
        logger.error("delivery/static: could not remove an orphaned output file", { path, keys, ...errorData(failed) });
        return err(failed);
      }
      if (gone < keys.length) return ok(removed);
    }
    if (interrupted()) return ok(removed);
    const recordedDone = await recordOrphansDone({ removed });
    return isErr(recordedDone) ? recordedDone : ok(removed);
  };

  return {
    publishedWithoutRow,
    otherSitesIn,
    findOrphans,
    readCandidates,
    recordOrphansDone,
    removeOrphans,
    readScan,
    scanOrphans,
  };
}
