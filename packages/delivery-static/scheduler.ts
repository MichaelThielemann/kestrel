import { randomUUID } from "node:crypto";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createBackgroundLoop, type PassOutcome } from "./loop.ts";
import type { Delivery, DeliveryError, RenderOutcome, StatusRow } from "./types.ts";
import { INDEXES_COALESCE_KEY, INDEXES_STALE, LLMS_COALESCE_KEY, LLMS_STALE, LOOP_BATCH, SEARCH_COALESCE_KEY, SEARCH_STALE, STATUS } from "./constants.ts";
import { errorText, transient } from "./helpers.ts";
import type { DeferredExport, Runtime } from "./runtime.ts";

export function createScheduler(rt: Runtime) {
  const { config, db, logger, events, now, dependencies, claimTtlMs, deliveredTypes, state } = rt.env;
  const { dbFailure, attemptsOf, backoffMs, logged } = rt.base;

  const claim = async (rowId: string): Promise<Result<string | null, DeliveryError>> => {
    const at = now();
    const released = await db.updateMany<StatusRow>(STATUS, { id: rowId, claimedAt: { lte: at - claimTtlMs } }, { claimedBy: null, claimedAt: null });
    if (isErr(released)) return err(dbFailure(released.error));
    const token = randomUUID();
    const won = await db.updateMany<StatusRow>(STATUS, { id: rowId, claimedBy: null }, { claimedBy: token, claimedAt: at });
    if (isErr(won)) return err(dbFailure(won.error));
    return ok(won.value === 1 ? token : null);
  };

  const release = async (rowId: string, token: string): Promise<void> => {
    const released = await db.updateMany<StatusRow>(STATUS, { id: rowId, claimedBy: token }, { claimedBy: null, claimedAt: null });
    if (isErr(released)) logger.error("delivery/static: could not release a render claim, it expires after claimTtlSeconds", { id: rowId, error: released.error.message });
  };

  const recordFailure = async (row: StatusRow, message: string): Promise<void> => {
    if (row.staleToken === null) return;
    const attempts = attemptsOf(row) + 1;
    const recorded = await db.updateMany<StatusRow>(STATUS, { id: row.id, staleToken: row.staleToken }, { staleAttempts: attempts, staleError: message, staleRetryAt: now() + backoffMs(attempts) });
    if (isErr(recorded)) logger.error("delivery/static: could not record a failed re-render", { id: row.id, error: recorded.error.message });
    logger.error("delivery/static: re-render failed", { type: row.type, docId: row.docId, locale: row.locale, attempts, error: message });
  };

  const renderMarked = async (row: StatusRow): Promise<Result<RenderOutcome, DeliveryError>> => {
    let outcome: Result<RenderOutcome, DeliveryError>;
    try {
      outcome = await rt.render.publishLocale(row.type, row.docId, row.locale === "" ? undefined : row.locale);
    } catch (error) {
      outcome = err(transient(`delivery/static: rendering ${row.type}/${row.docId}/${row.locale} threw: ${errorText(error)}`));
    }
    if (isErr(outcome)) await recordFailure(row, outcome.error.message);
    else if (outcome.value.failure !== null) await recordFailure(row, outcome.value.failure);
    return outcome;
  };

  const raise = async (event: string, coalesceKey: string, what: string): Promise<Result<void, DeliveryError>> => {
    try {
      await events?.emit(event, { coalesceKey });
    } catch (error) {
      return err(transient(`delivery/static: could not queue the ${what} export (${errorText(error)})`));
    }
    return ok();
  };

  const requestIndexFiles = async (): Promise<Result<void, DeliveryError>> => {
    if (dependencies.render === "background") {
      state.indexesWindowAt ??= now() + dependencies.indexesDelayMs;
      state.loop?.wake();
      return ok();
    }
    return raise(INDEXES_STALE, INDEXES_COALESCE_KEY, "index");
  };

  const requestDeferred = async (deferred: DeferredExport, event: string, coalesceKey: string, what: string): Promise<Result<void, DeliveryError>> => {
    if (dependencies.render === "background") {
      deferred.requested = true;
      state.loop?.wake();
      return ok();
    }
    return raise(event, coalesceKey, what);
  };

  const requestLlmsFull = async (): Promise<Result<void, DeliveryError>> => (config.llms.full ? requestDeferred(state.llmsFull, LLMS_STALE, LLMS_COALESCE_KEY, "llms-full.txt") : ok());

  const requestSearchIndex = async (): Promise<Result<void, DeliveryError>> => (config.search.enabled ? requestDeferred(state.search, SEARCH_STALE, SEARCH_COALESCE_KEY, "search index") : ok());

  const requestIndexesNow: Delivery["requestIndexes"] = async () => {
    logged("could not record an index export request, a restart before the export loses it", {})(await rt.exportfiles.recordIndexesRequest());
    const indexes = await requestIndexFiles();
    if (isErr(indexes)) return indexes;
    const llmsFull = await requestLlmsFull();
    if (isErr(llmsFull)) return llmsFull;
    return requestSearchIndex();
  };

  const entryPath = (row: Pick<StatusRow, "state" | "path"> | null): string | null => (row !== null && (row.state === "live" || row.state === "error") ? row.path : null);

  const requestAfterRender = async (before: StatusRow): Promise<void> => {
    logged("could not request an llms-full.txt export after a re-render", { id: before.id })(await requestLlmsFull());
    logged("could not request a search index export after a re-render", { id: before.id })(await requestSearchIndex());
    const after = await db.findOne<StatusRow>(STATUS, { id: before.id });
    if (!isErr(after) && entryPath(after.value) === entryPath(before)) return;
    logged("could not request an index export after a re-render", { id: before.id })(await requestIndexFiles());
  };

  const releaseExpiredClaims = async (): Promise<Result<number, DeliveryError>> => {
    const released = await db.updateMany<StatusRow>(STATUS, { claimedAt: { lte: now() - claimTtlMs } }, { claimedBy: null, claimedAt: null });
    if (isErr(released)) return err(dbFailure(released.error));
    return ok(released.value);
  };

  const unwrap = <T>(result: Result<T, DeliveryError>): T => {
    if (isErr(result)) throw new Error(result.error.message);
    return result.value;
  };

  const exportBackoffMs = (failures: number): number => Math.max(1000, backoffMs(failures));

  const attempt = async (run: () => Promise<Result<{ entries: number }, DeliveryError>>): Promise<string | null> => {
    try {
      const exported = await run();
      return isErr(exported) ? exported.error.message : null;
    } catch (error) {
      return errorText(error);
    }
  };

  const indexesDueAt = (): number | null => (state.indexesWindowAt === null ? state.indexesRetryAt : state.indexesRetryAt === null ? state.indexesWindowAt : Math.min(state.indexesWindowAt, state.indexesRetryAt));
  const indexesDue = (): boolean => {
    const due = indexesDueAt();
    return !state.stopping && due !== null && now() >= due;
  };

  const runIndexesWindow = async (): Promise<void> => {
    state.indexesWindowAt = null;
    state.indexesRetryAt = null;
    const failed = await attempt(rt.exportfiles.exportIndexesNow);
    if (failed === null) {
      state.indexesFailures = 0;
      return;
    }
    if (state.stopping) return;
    state.indexesFailures += 1;
    state.indexesRetryAt = now() + exportBackoffMs(state.indexesFailures);
    logger.error("delivery/static: the index export failed, the re-renders go on and the export is retried", { error: failed, attempts: state.indexesFailures, retryAt: state.indexesRetryAt });
  };

  const runDueIndexes = async (): Promise<void> => {
    if (dependencies.render === "background" && indexesDue()) await runIndexesWindow();
  };

  const runDeferred = async (deferred: DeferredExport, run: () => Promise<Result<{ entries: number }, DeliveryError>>, what: string): Promise<void> => {
    deferred.requested = false;
    deferred.retryAt = null;
    const failed = await attempt(run);
    if (failed === null) {
      deferred.failures = 0;
      return;
    }
    if (state.stopping) return;
    deferred.failures += 1;
    deferred.requested = true;
    deferred.retryAt = now() + exportBackoffMs(deferred.failures);
    logger.error(`delivery/static: the ${what} export failed and is retried`, { error: failed, attempts: deferred.failures, retryAt: deferred.retryAt });
  };

  const deferredDue = (deferred: DeferredExport): boolean => !state.stopping && deferred.requested && state.indexesWindowAt === null && (deferred.retryAt === null || now() >= deferred.retryAt);

  const deferredWakeAt = (deferred: DeferredExport): number | null => (deferred.requested && state.indexesWindowAt === null ? deferred.retryAt : null);

  const pass = async (): Promise<PassOutcome> => {
    unwrap(await releaseExpiredClaims());
    if (indexesDue()) await runIndexesWindow();
    const at = now();
    const due = await db.findMany<StatusRow>(STATUS, { staleRetryAt: { lte: at }, claimedBy: null, staleAttempts: { lt: dependencies.maxAttempts }, type: { in: deliveredTypes } }, { sort: { staleRetryAt: "asc" }, limit: LOOP_BATCH });
    if (isErr(due)) throw new Error(due.error.message);
    if (due.value.items.length > 0) {
      const token = randomUUID();
      const claimed = await db.updateMany<StatusRow>(STATUS, { id: { in: due.value.items.map((r) => r.id) }, claimedBy: null }, { claimedBy: token, claimedAt: at });
      if (isErr(claimed)) throw new Error(claimed.error.message);
      const mine = await db.findMany<StatusRow>(STATUS, { claimedBy: token }, { sort: { staleRetryAt: "asc" } });
      if (isErr(mine)) throw new Error(mine.error.message);
      for (const row of mine.value.items) {
        try {
          if (row.staleToken !== null && !state.stopping) {
            const renewed = await db.updateMany<StatusRow>(STATUS, { id: row.id, claimedBy: token }, { claimedAt: now() });
            if (isErr(renewed) || renewed.value !== 1) continue;
            await renderMarked(row);
            await requestAfterRender(row);
          }
        } finally {
          await release(row.id, token);
        }
      }
      return { busy: true, sleepMs: null };
    }
    if (deferredDue(state.search)) {
      await runDeferred(state.search, rt.exportfiles.exportSearchIndexNow, "search index");
      return { busy: true, sleepMs: null };
    }
    if (deferredDue(state.llmsFull)) {
      await runDeferred(state.llmsFull, rt.exportfiles.exportLlmsFullNow, "llms-full.txt");
      return { busy: true, sleepMs: null };
    }
    const next = await db.findMany<StatusRow>(STATUS, { staleRetryAt: { gt: at }, staleAttempts: { lt: dependencies.maxAttempts } }, { sort: { staleRetryAt: "asc" }, limit: 1 });
    if (isErr(next)) throw new Error(next.error.message);
    const wakeAts = [next.value.items[0]?.staleRetryAt ?? null, indexesDueAt(), deferredWakeAt(state.llmsFull), deferredWakeAt(state.search)].filter((v): v is number => v !== null);
    if (wakeAts.length === 0) return { busy: false, sleepMs: null };
    return { busy: false, sleepMs: Math.max(0, Math.min(...wakeAts) - now()) };
  };

  const start = (): void => {
    if (dependencies.render === "background" && state.loop === undefined) state.loop = createBackgroundLoop(pass, logger, "delivery/static");
  };

  return { start, claim, release, recordFailure, renderMarked, raise, requestIndexFiles, requestLlmsFull, requestSearchIndex, requestIndexesNow, entryPath, requestAfterRender, releaseExpiredClaims, unwrap, exportBackoffMs, attempt, indexesDueAt, indexesDue, runIndexesWindow, runDueIndexes, pass };
}
