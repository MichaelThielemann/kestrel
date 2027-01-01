import { createPacer } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { err, isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { INDEX_FILE_NAMES, isIndexFileName, readIndexFile, readSearchFile } from "./indexes.ts";
import { searchFileName } from "./search.ts";
import {
  ALL_OUTPUTS,
  BUILD,
  ORPHANS,
  RESTORE,
  RESUME_MIN_AGE_MS,
  START_EXPORT_DELAY_MS,
  STATE,
  STATUS,
  INDEXES_OUTCOME,
  LLMS_FULL_OUTCOME,
  MARKABLE,
  SEARCH_OUTCOME,
} from "./constants.ts";
import { isOpened, transient, transientOnly } from "./helpers.ts";
import { isRemovalMark, pendingOf } from "./leftfiles.ts";
import { Runtime } from "./runtime.ts";
import { prepareEnv } from "./setup.ts";
import type { Config, Delivery, DeliveryDeps, StateRow, StatusRow } from "./types.ts";

export {
  STATUS,
  DEPENDENCIES,
  DEPENDENCY_SETS,
  STATE,
  CHANGES,
  OUTPUT_STALE,
  INDEXES_STALE,
  LLMS_STALE,
  SEARCH_STALE,
  DATA_STALE,
  PATHS_CHANGED,
} from "./constants.ts";
export { normalizeSiteUrl, pageUrl } from "./site-url.ts";
export {
  INDEX_FILE_NAMES,
  INDEX_FILE_TYPES,
  isIndexFileName,
  type IndexFile,
  type IndexFileName,
  type SearchIndexFile,
} from "./indexes.ts";
export type { SearchIndexEntry } from "./search.ts";
export { publishedDataFields } from "./data-fields.ts";
export { keyFor, reservedMatch } from "./helpers.ts";
export { DELIVERY_REASONS, type DeliveryReason } from "./reasons.ts";
export type {
  Config,
  DataExportFile,
  DependenciesConfig,
  Delivery,
  DeliveryDeps,
  DeliveryError,
  ExportOutcome,
  FailedOutput,
  MovedPath,
  OutputTarget,
  PagesWithoutText,
  PublishStatus,
  RowState,
  StaleStatus,
  State,
  StatusRow,
  TypeConfig,
  TypeStatus,
  UndeliveredCount,
  Withheld,
  WithheldOutput,
  WithheldReason,
  WithheldStatus,
} from "./types.ts";

const INDEX_OUTCOMES = [INDEXES_OUTCOME, LLMS_FULL_OUTCOME, SEARCH_OUTCOME];

export async function createDeliveryStatic(
  config: Config,
  deps: DeliveryDeps,
  now: () => number = Date.now,
): Promise<Delivery> {
  const rt = new Runtime(await prepareEnv(config, deps, now));
  if (deps.localStart !== true) {
    await rt.foundfiles.record();
    rt.scheduler.start();
  }
  const { blobs, db, logger, dependencies, claimTtlMs, uploadedAssets, deliveredTypes, state } = rt.env;
  const { typeConfig, dbFailure, toPublic, readRow, pagedRows, logged, writeState } = rt.base;
  const optionsChanged = await rt.exportfiles.optionsChanged();
  const leftovers = await rt.datafiles.leftovers();
  await rt.datafiles.warnAboutPages();
  let startExport: NodeJS.Timeout | undefined;
  let startPaths: NodeJS.Timeout | undefined;

  const requestOutdated = async (
    rowsSwept: boolean,
    requested: ReadonlySet<string> = new Set(),
  ): Promise<ReadonlySet<string>> => {
    const outdated = await rt.exportfiles.outdated(rowsSwept);
    if (isErr(outdated))
      logger.error(
        "delivery/static: could not tell whether the index files and the data files are behind, the next recovery pass looks again",
        errorData(outdated.error),
      );
    if (rowsSwept && (isErr(outdated) || INDEX_OUTCOMES.some((id) => outdated.value.has(id))))
      logged(
        "could not record an index export request, a restart before the export loses it",
        {},
      )(await rt.exportfiles.recordIndexesRequest());
    const due = new Set(isErr(outdated) ? [] : [...outdated.value].filter((id) => !requested.has(id)));
    for (const [id, what, request] of [
      [INDEXES_OUTCOME, "index", rt.scheduler.requestIndexFiles],
      [LLMS_FULL_OUTCOME, "llms-full.txt", rt.scheduler.requestLlmsFull],
      [SEARCH_OUTCOME, "search index", rt.scheduler.requestSearchIndex],
    ] as const) {
      if (due.has(id)) logged(`could not request the ${what} export from the recovery pass`, {})(await request());
    }
    const dataRequested = await rt.scheduler.requestDataOnce(async () => ok(rt.datafiles.among(due)));
    if (isErr(dataRequested))
      logger.error(
        "delivery/static: could not request the data files from the recovery pass, the next one tries again",
        errorData(dataRequested.error),
      );
    return due;
  };

  const compareFiles = async (): Promise<boolean> => {
    let found = false;
    for (const compared of [...(await rt.exportfiles.indexFiles.compare()), await rt.datafiles.compare()]) {
      if (isErr(compared)) {
        logger.error(
          "delivery/static: could not compare the stored index, search and data files with their records, the next recovery pass tries again",
          errorData(compared.error),
        );
        continue;
      }
      found ||= compared.value.found;
      const [first] = compared.value.unread;
      if (first !== undefined)
        logger.error(
          "delivery/static: could not read stored files to compare them with their records, because the blob store did not answer for them; the next recovery pass reads these again, and if it logs this too, check them in the store",
          { keys: compared.value.unread.map(({ key }) => key), ...errorData(first.error) },
        );
    }
    return found;
  };

  const removeLeftovers = async (): Promise<void> => {
    const indexesGone = await rt.exportfiles.indexFiles.removeLeftovers();
    if (isErr(indexesGone))
      logger.error(
        "delivery/static: could not remove the index files that are no longer written, the next recovery pass tries again",
        errorData(indexesGone.error),
      );
    const leftGone = await rt.datafiles.removeLeftovers();
    if (isErr(leftGone))
      logger.error(
        "delivery/static: could not remove the data files of a collection that is no longer listed, the next recovery pass tries again",
        errorData(leftGone.error),
      );
  };

  return {
    publish: rt.render.publish,
    async unpublish(type, id) {
      typeConfig(type);
      return rt.undelivered.unpublishOutputs(type, id);
    },
    async status(type, id) {
      typeConfig(type);
      const page = await db.findMany<StatusRow>(STATUS, { type, docId: id }, { sort: { locale: "asc" } });
      if (isErr(page)) return err(dbFailure(page.error));
      const isShown = (row: StatusRow): boolean =>
        (row.state !== "deleted" && !isOpened(row)) || pendingOf(row) !== null;
      return ok(page.value.items.filter(isShown).map(toPublic));
    },
    async publishAll(type) {
      typeConfig(type);
      uploadedAssets.clear();
      let documents = 0;
      let live = 0;
      let errors = 0;
      let withheld = 0;
      const pace = createPacer();
      const walked = await rt.base.eachEntries(type, { pace }, async (entries) => {
        for (const doc of entries) {
          await pace();
          documents += 1;
          const published = await rt.render.publishLocales(type, doc.id);
          if (isErr(published)) return published;
          for (const error of published.value.contended) {
            errors += 1;
            logger.error(
              "delivery/static: an output was left out of a publish of every page, which goes on without it",
              {
                type,
                docId: doc.id,
                ...errorData(error),
                hint: "publish the page again once nothing else writes it",
              },
            );
          }
          for (const s of published.value.statuses) {
            if (s.state === "live") live += 1;
            if (s.state === "error") errors += 1;
            if (s.state === "withheld") withheld += 1;
          }
        }
        return ok();
      });
      return isErr(walked) ? walked : ok({ documents, live, errors, withheld });
    },
    exportIndexes: rt.exportfiles.exportIndexesNow,
    exportLlmsFull: rt.exportfiles.exportLlmsFullNow,
    exportSearchIndex: rt.exportfiles.exportSearchIndexNow,
    async readIndexFile(name) {
      if (!isIndexFileName(name))
        throw new Error(`delivery/static: "${String(name)}" is not an index file (${INDEX_FILE_NAMES.join(", ")})`);
      const read = await readIndexFile(blobs, config.prefix, name);
      if (isErr(read)) return err(transientOnly(read.error, "blobstore@1"));
      return read;
    },
    async readSearchIndex(file) {
      if (!config.search.enabled || !rt.env.deliveredLocales.some((locale) => searchFileName(locale) === file))
        return ok(null);
      const read = await readSearchFile(blobs, config.prefix, file);
      if (isErr(read)) return err(transientOnly(read.error, "blobstore@1"));
      return read;
    },
    exportData: rt.datafiles.exportDataNow,
    readData: rt.datafiles.readData,
    markDependents: rt.dependents.markDependents,
    markMoved: rt.dependents.markMoved,
    markAll: rt.dependents.markAll,
    markPaths: rt.dependents.markPaths,
    markWithheld: rt.dependents.markWithheld,
    servedPaths: rt.dependents.servedPaths,
    deliveredPaths: rt.servedat.deliveredPaths,
    async checkBuild(build, databaseRestoredAt = null) {
      const stored = await db.findOne<StateRow>(STATE, { id: BUILD });
      if (isErr(stored)) return err(dbFailure(stored.error));
      const changed = stored.value?.value !== build;
      const restore = databaseRestoredAt === null ? null : String(databaseRestoredAt);
      const handled = restore === null ? ok(null) : await db.findOne<StateRow>(STATE, { id: RESTORE });
      if (isErr(handled)) return err(dbFailure(handled.error));
      const restored = restore !== null && handled.value?.value !== restore;
      if (restored) {
        const recorded = await db.createOne<StateRow>(STATE, {
          id: ORPHANS,
          value: JSON.stringify({ at: now(), removed: 0, restored: true }),
          seq: null,
          updatedAt: now(),
        });
        if (isErr(recorded) && recorded.error.code !== "CONFLICT") return err(dbFailure(recorded.error));
        state.orphansDone = true;
      }
      const found = restored ? await rt.foundfiles.recordRestored() : ok();
      if (isErr(found)) return found;
      let marked = 0;
      if (changed || restored) {
        for (const type of deliveredTypes) {
          const all = await rt.dependents.markAll(type);
          if (isErr(all)) return all;
          marked += all.value.marked;
        }
        const written = await writeState(BUILD, build);
        if (isErr(written)) return written;
      }
      if (restored) {
        const noted = await writeState(RESTORE, restore);
        if (isErr(noted)) return noted;
        logWarn(logger, "delivery/static: the database was restored from a backup, so every output is rendered again");
      }
      state.buildChecked = true;
      return ok({ changed, restored, marked });
    },
    async republishOutput(target) {
      typeConfig(target.type);
      const found = await readRow(target.type, target.docId, target.locale);
      if (isErr(found)) return found;
      if (found.value === null || (found.value.state === "deleted" && !isRemovalMark(found.value.staleToken)))
        return ok({ rendered: false, state: null });
      const token = await rt.scheduler.claim(found.value.id);
      if (isErr(token)) return token;
      if (token.value === null)
        return err(
          transient(
            `delivery/static: ${target.type}/${target.docId}/${target.locale} is being rendered elsewhere – try again`,
          ),
        );
      let rendered = false;
      try {
        const row = await db.findOne<StatusRow>(STATUS, { id: found.value.id });
        if (isErr(row)) return err(dbFailure(row.error));
        if (row.value !== null && isRemovalMark(row.value.staleToken)) {
          const settled = await rt.retries.retry(row.value);
          if (isErr(settled)) return settled;
          const state = row.value.state === "deleted" ? null : row.value.state;
          return settled.value === null
            ? ok({ rendered: false, state })
            : err(
                transient(
                  `delivery/static: ${target.type}/${target.docId}/${target.locale}: ${rt.retries.shownError(settled.value.left) ?? "files are still stored"}`,
                ),
              );
        }
        if (row.value === null || row.value.state === "deleted" || row.value.staleToken === null)
          return ok({
            rendered: false,
            state: row.value === null || row.value.state === "deleted" ? null : row.value.state,
          });
        rendered = true;
        const outcome = await rt.scheduler.renderMarked(row.value);
        if (isErr(outcome)) return outcome;
        if (outcome.value.failure !== null)
          return err(
            transient(
              `delivery/static: re-rendering ${target.type}/${target.docId}/${target.locale} failed: ${outcome.value.failure.error}`,
              outcome.value.cause,
            ),
          );
        return ok({ rendered: true, state: outcome.value.status?.state ?? null });
      } finally {
        await rt.scheduler.release(found.value.id, token.value);
        if (rendered) await rt.scheduler.requestAfterRender(found.value);
      }
    },
    requestIndexes: rt.scheduler.requestIndexesNow,
    exportChangedOptions() {
      const indexes = isErr(optionsChanged) || optionsChanged.value || isErr(leftovers) || leftovers.value;
      if (dependencies.render !== "background" || startExport !== undefined || (!indexes && rt.env.data.size === 0))
        return;
      startExport = setTimeout(
        () => {
          if (state.stopping) return;
          if (indexes) state.indexesWindowAt ??= now();
          state.loop?.wake();
          void rt.scheduler.requestDataOnce(async () => ok([]), 0);
        },
        Math.max(START_EXPORT_DELAY_MS, dependencies.indexesDelayMs),
      );
      startExport.unref();
    },
    announcePathsAfterStart() {
      if (deps.localStart === true || startPaths !== undefined) return;
      startPaths = setTimeout(() => {
        if (!state.stopping)
          void rt.scheduler
            .announcePaths()
            .then(
              logged(
                "could not announce after the start that a page may be served at another address, so a redirect to it waits for the next recovery pass",
                {},
              ),
            );
      }, START_EXPORT_DELAY_MS);
      startPaths.unref();
    },
    async resumeStale() {
      const settled = await rt.copies.settleCopies();
      if (isErr(settled))
        logger.error(
          "delivery/static: could not settle the precompressed copies, the next recovery pass tries again",
          errorData(settled.error),
        );
      const released = await rt.scheduler.releaseExpiredClaims();
      if (isErr(released)) return released;
      await rt.foundfiles.record();
      const at = now();
      let swept = 0;
      const resumed = await rt.retries.resumePending(at);
      if (isErr(resumed)) return resumed;
      const undelivered = await rt.undelivered.retireUndelivered();
      if (isErr(undelivered))
        logger.error(
          "delivery/static: could not unpublish the outputs that are no longer delivered, the next recovery pass tries again",
          errorData(undelivered.error),
        );
      const tombstones = await rt.retries.sweepTombstones(at);
      if (isErr(tombstones)) return tombstones;
      swept += tombstones.value;
      const rowsSwept = swept;
      const pending = await rt.depsets.sweepSets({ state: "pending", createdAt: { lte: at - claimTtlMs } });
      if (isErr(pending)) return pending;
      const retired = await rt.depsets.sweepSets({ state: "retired" });
      if (isErr(retired)) return retired;
      swept += pending.value + retired.value;
      const newest = await rt.changes.readSequence();
      if (isErr(newest)) return newest;
      const pruned = await rt.changes.pruneChanges(newest.value);
      if (isErr(pruned)) return pruned;
      let aged = 0;
      if (dependencies.maxAgeSeconds !== null) {
        const old: string[] = [];
        const walked = await pagedRows(
          { state: "live", publishedAt: { lte: at - dependencies.maxAgeSeconds * 1000 } },
          (rows) => {
            for (const row of rows) old.push(row.id);
            return ok();
          },
        );
        if (isErr(walked)) return walked;
        const marked = await rt.marking.markRows(old, ["live"]);
        if (isErr(marked)) return marked;
        aged = marked.value;
      }
      let dispatched = 0;
      const due = await pagedRows(
        {
          staleAt: { lte: at - RESUME_MIN_AGE_MS },
          claimedBy: null,
          staleRetryAt: { lte: at },
          staleAttempts: { lt: dependencies.maxAttempts },
          type: { in: deliveredTypes },
        },
        async (rows) => {
          dispatched += rows.length;
          return rt.marking.dispatch(rows);
        },
      );
      if (isErr(due)) return due;
      const requested = await requestOutdated(rowsSwept > 0);
      const orphans = await rt.orphans.removeOrphans();
      if (isErr(orphans))
        logger.error(
          "delivery/static: the one-time removal of orphaned output files failed, the next recovery pass tries again",
          errorData(orphans.error),
        );
      const scanned = await rt.orphans.scanOrphans();
      if (isErr(scanned))
        logger.error(
          "delivery/static: the scan for orphaned output files failed, the next recovery pass tries again",
          errorData(scanned.error),
        );
      if (await compareFiles()) await requestOutdated(false, requested);
      await removeLeftovers();
      return ok({
        released: released.value,
        swept,
        dispatched,
        aged,
        orphans: isErr(orphans) ? 0 : orphans.value,
        undelivered: isErr(undelivered) ? [] : undelivered.value,
      });
    },
    async retryStale() {
      const failed: string[] = [];
      const refused: StatusRow[] = [];
      const walked = await pagedRows(
        { staleToken: { ne: null }, staleAttempts: { gte: dependencies.maxAttempts } },
        (rows) => {
          for (const row of rows) {
            if (isRemovalMark(row.staleToken)) refused.push(row);
            else failed.push(row.id);
          }
          return ok();
        },
      );
      if (isErr(walked)) return walked;
      const marked = await rt.marking.markRows(failed, ALL_OUTPUTS);
      if (isErr(marked)) return marked;
      const armed = await rt.retries.rearm(refused);
      if (isErr(armed)) return armed;
      return ok({ retried: marked.value + armed.value });
    },
    async readStaleStatus() {
      const counts = await Promise.all([
        db.count(STATUS, { staleToken: { ne: null }, staleAttempts: { lt: dependencies.maxAttempts } }),
        db.count(STATUS, { staleToken: { ne: null }, staleAttempts: { gte: dependencies.maxAttempts } }),
        db.count(STATUS, { claimedBy: { ne: null } }),
        db.count(STATUS, { depSet: null, state: { in: MARKABLE } }),
      ]);
      const values: number[] = [];
      for (const c of counts) {
        if (isErr(c)) return err(dbFailure(c.error));
        values.push(c.value);
      }
      const oldest = await db.findMany<StatusRow>(
        STATUS,
        { staleToken: { ne: null } },
        { sort: { staleAt: "asc" }, limit: 1 },
      );
      if (isErr(oldest)) return err(dbFailure(oldest.error));
      const [stale = 0, failedCount = 0, rendering = 0, unknown = 0] = values;
      const indexes = await rt.exportfiles.readOutcome(INDEXES_OUTCOME);
      if (isErr(indexes)) return indexes;
      const llmsFull = await rt.exportfiles.readOutcome(LLMS_FULL_OUTCOME);
      if (isErr(llmsFull)) return llmsFull;
      const search = await rt.exportfiles.readOutcome(SEARCH_OUTCOME);
      if (isErr(search)) return search;
      const data = await rt.datafiles.readOutcome();
      if (isErr(data)) return data;
      const delivered = await rt.undelivered.readDelivered();
      if (isErr(delivered)) return delivered;
      const undelivered =
        delivered.value === null || delivered.value.outputs.length === 0
          ? null
          : { at: delivered.value.at, outputs: delivered.value.outputs };
      const orphans = await rt.orphans.readScan();
      if (isErr(orphans)) return orphans;
      const numbers = await rt.failures.readNumbers(stale);
      if (isErr(numbers)) return numbers;
      return ok({
        ...numbers.value,
        stale,
        failed: failedCount,
        rendering,
        unknown,
        oldestStaleAt: oldest.value.items[0]?.staleAt ?? null,
        abandoned: state.abandoned,
        exports: { indexes: indexes.value, llmsFull: llmsFull.value, search: search.value, data: data.value },
        undelivered,
        orphans: orphans.value,
      });
    },
    readTypeStatus: rt.failures.readTypeStatus,
    hasType: rt.failures.isModelType,
    async close() {
      await rt.mediachanges.flush();
      state.stopping = true;
      clearTimeout(startExport);
      clearTimeout(startPaths);
      await state.loop?.stop();
    },
  };
}
