import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { createIndexFiles, type ExportCount, type IndexCandidate } from "./indexes.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { SearchFileRecord, SearchFileVersion, SearchFilesDeps } from "./searchfiles.ts";
import type { Delivery, DeliveryError, ExportOutcome, StateRow, StatusRow } from "./types.ts";
import { INDEXES_OUTCOME, INDEXES_REQUESTED, LLMS_FULL_OUTCOME, MARKABLE, SEARCH_FILE, SEARCH_OUTCOME, STATE, STATUS } from "./constants.ts";
import { keyFor, transientOnly } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createExportfiles(rt: Runtime) {
  const { config, content, blobs, db, logger, now, model, locales, siteUrl, robots, deliveredTypes, deliveredLocales, claimTtlMs, state } = rt.env;
  const { typeConfig, dbFailure, pagedRows, logged, writeState } = rt.base;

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
    ...(row.version === null ? {} : { revision: `${row.version}.${state.outputWrites.get(htmlKeyOf(row, path)) ?? 0}` }),
    html: async () => {
      const blob = await blobs.get(htmlKeyOf(row, path));
      if (isErr(blob)) return err(transientOnly(blob.error, "blobstore@1"));
      return ok(blob.value ? new TextDecoder().decode(blob.value) : null);
    },
  });

  const isVersion = (value: unknown): value is SearchFileVersion => isRecord(value) && typeof value.hash === "string" && typeof value.owners === "string";

  const parseRecord = (raw: string | null | undefined): SearchFileRecord => {
    try {
      const parsed: unknown = JSON.parse(raw ? raw : "[]");
      return Array.isArray(parsed) ? parsed.filter(isVersion) : [];
    } catch {
      return [];
    }
  };

  const searchRecords: SearchFilesDeps["records"] = {
    names: async () => {
      const rows = await db.findMany<StateRow>(STATE, { id: { like: `${SEARCH_FILE}%` } });
      if (isErr(rows)) return err(dbFailure(rows.error));
      return ok(rows.value.items.filter((row) => parseRecord(row.value).length > 0).map((row) => row.id.slice(SEARCH_FILE.length)));
    },
    read: async (name) => {
      const row = await db.findOne<StateRow>(STATE, { id: `${SEARCH_FILE}${name}` });
      return isErr(row) ? err(dbFailure(row.error)) : ok(parseRecord(row.value?.value));
    },
    write: (name, record) => writeState(`${SEARCH_FILE}${name}`, record.length === 0 ? "" : JSON.stringify(record)),
  };

  const indexFiles = createIndexFiles(
    { siteUrl, sitemap: config.sitemap, robots, llms: config.llms, search: config.search, prefix: config.prefix, precompress: config.precompress },
    {
      content,
      blobs,
      logger,
      copiesReady: () => rt.copies.copiesReady(),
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
      searchRecords,
      onSearchBehind: async () => logged("could not request a search index export after pages were taken out of it", {})(await rt.scheduler.requestSearchIndex()),
    },
  );

  const isOutcome = (value: unknown): value is Omit<ExportOutcome, "skipped"> & { skipped?: unknown } => isRecord(value) && typeof value.at === "number" && typeof value.entries === "number" && (value.error === null || typeof value.error === "string");

  const readOutcome = async (id: string): Promise<Result<ExportOutcome | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      return ok(isOutcome(parsed) ? { at: parsed.at, entries: parsed.entries, error: parsed.error, skipped: parsed.skipped === true } : null);
    } catch {
      return ok(null);
    }
  };

  const recorded = (id: string, startedAt?: number) => async (outcome: Result<ExportCount, KestrelError>): Promise<Result<{ entries: number }, DeliveryError>> => {
    if (isErr(outcome) && state.stopping) return err(transientOnly(outcome.error, "index export"));
    const entry: ExportOutcome = isErr(outcome) ? { at: now(), entries: 0, error: outcome.error.message, skipped: false } : { at: now(), entries: outcome.value.entries, error: null, skipped: outcome.value.skipped === true };
    logged("could not record the outcome of an export", { id })(await writeState(id, JSON.stringify(startedAt === undefined ? entry : { ...entry, startedAt })));
    if (isErr(outcome)) return err(transientOnly(outcome.error, "index export"));
    return ok({ entries: outcome.value.entries });
  };

  const exportIndexesNow: Delivery["exportIndexes"] = async () => {
    const startedAt = now();
    return recorded(INDEXES_OUTCOME, startedAt)(await indexFiles.exportIndexes());
  };
  const exportLlmsFullNow: Delivery["exportLlmsFull"] = async () => recorded(LLMS_FULL_OUTCOME)(await indexFiles.exportLlmsFull());

  const exportSearchIndexNow: Delivery["exportSearchIndex"] = async () => recorded(SEARCH_OUTCOME)(await indexFiles.exportSearchIndex());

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

  const indexesBehind = async (): Promise<Result<boolean, DeliveryError>> => {
    const startedAt = await indexesStartedAt();
    if (isErr(startedAt)) return startedAt;
    if (startedAt.value === null) return ok(true);
    const since = startedAt.value - claimTtlMs;
    const changed = await db.findMany<StatusRow>(STATUS, { updatedAt: { gte: since } }, { limit: 1 });
    if (isErr(changed)) return err(dbFailure(changed.error));
    if (changed.value.items.length > 0) return ok(true);
    const requested = await db.findOne<StateRow>(STATE, { id: INDEXES_REQUESTED, updatedAt: { gte: since } });
    if (isErr(requested)) return err(dbFailure(requested.error));
    return ok(requested.value !== null);
  };

  return { filterFor, htmlKeyOf, candidateOf, indexFiles, isOutcome, readOutcome, recorded, exportIndexesNow, exportLlmsFullNow, exportSearchIndexNow, recordIndexesRequest, indexesBehind };
}
