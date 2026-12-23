import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { nextTurn, sha256 } from "./encoding.ts";
import { createIndexFiles, type ExportCount, type IndexCandidate } from "./indexes.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Delivery, DeliveryError, ExportOutcome, StateRow, StatusRow } from "./types.ts";
import { APPLIED_OPTIONS, INDEXES_OUTCOME, INDEXES_REQUESTED, LLMS_FULL_OUTCOME, MARKABLE, PENDING_OPTIONS, SEARCH_FILE, SEARCH_OUTCOME, STATE, STATUS } from "./constants.ts";
import { hashesOf, keyFor, transientOnly } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createExportfiles(rt: Runtime) {
  const { config, content, blobs, db, logger, now, model, locales, siteUrl, robots, deliveredTypes, deliveredLocales, claimTtlMs, state } = rt.env;
  const { typeConfig, dbFailure, pagedRows, logged, writeState, fileRecords } = rt.base;

  const filterFor = (type: string): Filter => {
    const tc = typeConfig(type);
    return { [tc.statusField]: tc.publishedValue };
  };

  const htmlKeyOf = (row: StatusRow, path: string): string => {
    const recordedHtml = row.writtenKeys?.html;
    return recordedHtml !== undefined && rt.removal.underPath(recordedHtml, path) ? recordedHtml : keyFor(config.prefix, path, "html");
  };

  const candidateOf = (row: StatusRow, path: string, rowState: "live" | "error"): IndexCandidate => ({
    rowId: row.id,
    type: row.type,
    docId: row.docId,
    locale: row.locale,
    path,
    state: rowState,
    htmlKey: htmlKeyOf(row, path),
    ...(row.version === null ? {} : { revision: `${row.version}.${state.outputWrites.get(htmlKeyOf(row, path))?.count ?? 0}` }),
    htmlHashes: hashesOf(row)?.[htmlKeyOf(row, path)],
    writtenFor: () => state.outputWrites.get(htmlKeyOf(row, path))?.rowId,
    html: async () => {
      const blob = await blobs.get(htmlKeyOf(row, path));
      if (isErr(blob)) return err(transientOnly(blob.error, "blobstore@1"));
      return ok(blob.value ? { text: new TextDecoder().decode(blob.value), hash: sha256(blob.value) } : null);
    },
  });

  const indexFiles = createIndexFiles(
    { siteUrl, sitemap: config.sitemap, robots, llms: config.llms, search: config.search, unlistedPaths: config.unlistedPaths, prefix: config.prefix, precompress: config.precompress, claimTtlMs },
    {
      content,
      blobs,
      logger,
      now,
      copiesReady: () => rt.copies.copiesReady(),
      copiesLeft: () => rt.copies.copiesLeft(),
      fallback: config.fallback,
      defaultLocale: model.defaultLocale,
      hasLocales: locales.length > 0,
      types: deliveredTypes,
      filterFor,
      candidates: (type, visit) =>
        pagedRows({ type, state: { in: MARKABLE }, path: { ne: null }, locale: { in: deliveredLocales } }, async (rows) => {
          const page: IndexCandidate[] = [];
          for (const row of rows) if (row.path !== null && (row.state === "live" || row.state === "error")) page.push(candidateOf(row, row.path, row.state));
          const visited = await visit(page);
          if (isErr(visited)) return err(transientOnly(visited.error, "index export"));
          return ok();
        }),
      publishedExists: () => rt.orphans.publishedWithoutRow("withheld"),
      written: {
        read: async (file) => {
          const row = await db.findOne<StateRow>(STATE, { id: file });
          return isErr(row) ? err(dbFailure(row.error)) : ok(row.value?.value || null);
        },
        write: (file, hash) => writeState(file, hash ?? ""),
      },
      stopping: () => state.stopping,
      interleave: () => rt.scheduler.runDueIndexes(),
      locales: deliveredLocales,
      searchRecords: fileRecords(SEARCH_FILE),
      onSearchBehind: async () => logged("could not request a search index export after pages were taken out of it", {})(await rt.scheduler.requestSearchIndex()),
    },
  );

  const isOutcome = (value: unknown): value is Omit<ExportOutcome, "skipped"> & { skipped?: unknown; files?: unknown; key?: unknown } => isRecord(value) && typeof value.at === "number" && typeof value.entries === "number" && (value.error === null || typeof value.error === "string");

  const readRecorded = async (id: string): Promise<Result<(ExportOutcome & { files: string | null; key: string | null }) | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      return ok(isOutcome(parsed) ? { at: parsed.at, entries: parsed.entries, error: parsed.error, skipped: parsed.skipped === true, files: typeof parsed.files === "string" ? parsed.files : null, key: typeof parsed.key === "string" ? parsed.key : null } : null);
    } catch {
      return ok(null);
    }
  };

  const readOutcome = async (id: string): Promise<Result<ExportOutcome | null, DeliveryError>> => {
    const read = await readRecorded(id);
    if (isErr(read) || read.value === null) return isErr(read) ? read : ok(null);
    const { at, entries, error, skipped } = read.value;
    return ok({ at, entries, error, skipped });
  };

  const unlisted = [...new Set(config.unlistedPaths)].sort();
  const exportsWithOptions = [
    { id: INDEXES_OUTCOME, on: true, options: JSON.stringify({ unlisted }), unrecorded: JSON.stringify({ unlisted: [] }) },
    { id: LLMS_FULL_OUTCOME, on: config.llms.full, options: JSON.stringify({ unlisted }), unrecorded: JSON.stringify({ unlisted: [] }) },
    { id: SEARCH_OUTCOME, on: config.search.enabled, options: JSON.stringify({ unlisted, maxTextChars: config.search.maxTextChars }), unrecorded: "" },
  ].map((entry) => (entry.on ? entry : { ...entry, options: "", unrecorded: "" }));
  type ExportOptions = (typeof exportsWithOptions)[number];

  const isApplied = async ({ id, options, unrecorded }: ExportOptions): Promise<Result<boolean, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: `${APPLIED_OPTIONS}${id}` });
    if (isErr(row)) return err(dbFailure(row.error));
    return ok((row.value?.value ?? unrecorded) === options);
  };

  const recordApplied = async (entry: ExportOptions): Promise<Result<void, DeliveryError>> => {
    const before = await isApplied(entry);
    if (isErr(before)) return before;
    return before.value ? ok() : writeState(`${APPLIED_OPTIONS}${entry.id}`, entry.options);
  };

  const recorded = (id: string, startedAt?: number) => async (outcome: Result<ExportCount, KestrelError>): Promise<Result<{ entries: number }, DeliveryError>> => {
    if (isErr(outcome) && state.stopping) return err(transientOnly(outcome.error, "index export"));
    const ran = exportsWithOptions.find((candidate) => candidate.id === id && candidate.on);
    if (ran !== undefined && !isErr(outcome) && outcome.value.skipped !== true) logged("could not record the options of an export, the next index export repeats it", { id })(await recordApplied(ran));
    const entry: ExportOutcome = isErr(outcome) ? { at: now(), entries: 0, error: outcome.error.message, skipped: false } : { at: now(), entries: outcome.value.entries, error: null, skipped: outcome.value.skipped === true };
    const files = isErr(outcome) ? undefined : outcome.value.files;
    logged("could not record the outcome of an export", { id })(await writeState(id, JSON.stringify({ ...entry, ...(startedAt === undefined ? {} : { startedAt }), ...(files === undefined ? {} : { files }) })));
    return isErr(outcome) ? err(transientOnly(outcome.error, "index export")) : ok({ entries: outcome.value.entries });
  };

  const runWithNewOptions = async (indexesWritten: boolean): Promise<Result<void, DeliveryError>> => {
    let failed: DeliveryError | null = null;
    for (const entry of exportsWithOptions) {
      if (entry.id === INDEXES_OUTCOME) continue;
      const current = await isApplied(entry);
      if (!isErr(current) && current.value) continue;
      if (!isErr(current) && !entry.on && !indexesWritten) continue;
      const run = (): Promise<Result<ExportCount, KestrelError>> => (entry.id === SEARCH_OUTCOME ? indexFiles.exportSearchIndex(true) : indexFiles.exportLlmsFull(true));
      const exported: Result<unknown, DeliveryError> = isErr(current) ? current : entry.on ? await recorded(entry.id)(await run()) : await recordApplied(entry);
      if (isErr(exported)) failed ??= exported.error;
    }
    return failed === null ? ok() : err(failed);
  };

  const notePending = async (): Promise<Result<void, DeliveryError>> => {
    for (const entry of exportsWithOptions) {
      const current = await isApplied(entry);
      if (isErr(current)) return current;
      if (current.value) continue;
      const noted = await writeState(`${APPLIED_OPTIONS}${entry.id}`, PENDING_OPTIONS);
      if (isErr(noted)) return noted;
    }
    return ok();
  };

  const exportIndexesNow: Delivery["exportIndexes"] = async () => {
    const startedAt = now();
    const noted = await notePending();
    if (isErr(noted)) return recorded(INDEXES_OUTCOME, startedAt)(noted);
    const written = await indexFiles.exportIndexes();
    await nextTurn();
    const repeated = await runWithNewOptions(!isErr(written));
    const removed = await rt.datafiles.removeLeftovers();
    const after = isErr(repeated) ? repeated : removed;
    return recorded(INDEXES_OUTCOME, startedAt)(isErr(after) && !isErr(written) ? after : written);
  };
  const exportLlmsFullNow: Delivery["exportLlmsFull"] = async () => recorded(LLMS_FULL_OUTCOME)(await indexFiles.exportLlmsFull());

  const exportSearchIndexNow: Delivery["exportSearchIndex"] = async () => recorded(SEARCH_OUTCOME)(await indexFiles.exportSearchIndex());

  const llmsFullBehind = async (): Promise<Result<boolean, DeliveryError>> => {
    const last = await readRecorded(LLMS_FULL_OUTCOME);
    return isErr(last) ? last : ok(last.value !== null && last.value.error !== null);
  };

  const searchBehind = async (): Promise<Result<boolean, DeliveryError>> => {
    const last = await readRecorded(SEARCH_OUTCOME);
    if (isErr(last)) return last;
    if (last.value === null || last.value.error !== null || last.value.skipped) return ok(last.value !== null && last.value.error !== null);
    const stored = await indexFiles.searchDigest();
    return isErr(stored) ? err(transientOnly(stored.error, "index export")) : ok(stored.value === null || stored.value !== last.value.files);
  };

  const indexesStartedAt = async (): Promise<Result<number | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: INDEXES_OUTCOME });
    if (isErr(row)) return err(dbFailure(row.error));
    try {
      const parsed: unknown = JSON.parse(row.value?.value ?? "null");
      return ok(isRecord(parsed) && parsed.error === null && typeof parsed.startedAt === "number" ? parsed.startedAt : null);
    } catch {
      return ok(null);
    }
  };

  const recordIndexesRequest = async (): Promise<Result<void, DeliveryError>> => writeState(INDEXES_REQUESTED, "");

  const optionsChanged = async (): Promise<Result<boolean, DeliveryError>> => {
    for (const entry of exportsWithOptions) {
      const current = await isApplied(entry);
      if (isErr(current)) return current;
      if (!current.value) return ok(true);
    }
    return ok(false);
  };

  const indexesBehind = async (): Promise<Result<boolean, DeliveryError>> => {
    const changed = await optionsChanged();
    if (isErr(changed) || changed.value) return changed;
    const startedAt = await indexesStartedAt();
    if (isErr(startedAt)) return startedAt;
    if (startedAt.value === null) return ok(true);
    const since = startedAt.value - claimTtlMs;
    const newer = await db.findMany<StatusRow>(STATUS, { updatedAt: { gte: since } }, { limit: 1 });
    if (isErr(newer)) return err(dbFailure(newer.error));
    if (newer.value.items.length > 0) return ok(true);
    const requested = await db.findOne<StateRow>(STATE, { id: INDEXES_REQUESTED, updatedAt: { gte: since } });
    if (isErr(requested)) return err(dbFailure(requested.error));
    return ok(requested.value !== null);
  };

  return { filterFor, htmlKeyOf, candidateOf, indexFiles, isOutcome, readRecorded, readOutcome, recorded, exportIndexesNow, exportLlmsFullNow, exportSearchIndexNow, recordIndexesRequest, optionsChanged, indexesBehind, llmsFullBehind, searchBehind };
}
