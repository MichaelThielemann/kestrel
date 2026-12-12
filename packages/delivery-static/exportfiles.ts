import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { createIndexFiles, type ExportCount, type IndexCandidate } from "./indexes.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Delivery, DeliveryError, ExportOutcome, StateRow, StatusRow } from "./types.ts";
import { INDEXES_OUTCOME, LLMS_FULL_OUTCOME, MARKABLE, STATE } from "./constants.ts";
import { keyFor, transientOnly } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createExportfiles(rt: Runtime) {
  const { config, content, blobs, db, logger, now, model, locales, siteUrl, robots, deliveredTypes, deliveredLocales, state } = rt.env;
  const { typeConfig, dbFailure, pagedRows, logged, writeState } = rt.base;

  const filterFor = (type: string): Filter => {
    const tc = typeConfig(type);
    return { [tc.statusField]: tc.publishedValue };
  };

  const candidateOf = (row: StatusRow, path: string, state: "live" | "error"): IndexCandidate => ({
    rowId: row.id,
    type: row.type,
    docId: row.docId,
    locale: row.locale,
    path,
    state,
    html: async () => {
      const recordedHtml = row.writtenKeys?.html;
      const key = recordedHtml !== undefined && rt.removal.underPath(recordedHtml, path) ? recordedHtml : keyFor(config.prefix, path, "html");
      const blob = await blobs.get(key);
      if (isErr(blob)) return err(transientOnly(blob.error, "blobstore@1"));
      return ok(blob.value ? new TextDecoder().decode(blob.value) : null);
    },
  });

  const publishedExists = async (): Promise<Result<boolean, DeliveryError>> => {
    for (const type of deliveredTypes) {
      for (const locale of locales.length > 0 ? locales : [undefined]) {
        const page = await content.list(type, filterFor(type), { ...(locale === undefined ? {} : { locale }), limit: 1 });
        if (isErr(page)) return err(transientOnly(page.error, "content@1"));
        if (page.value.items.length > 0) return ok(true);
      }
    }
    return ok(false);
  };

  const indexFiles = createIndexFiles(
    { siteUrl, sitemap: config.sitemap, robots, llms: config.llms, prefix: config.prefix, precompress: config.precompress },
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
      publishedExists,
      written: {
        read: async (file) => {
          const row = await db.findOne<StateRow>(STATE, { id: file });
          return isErr(row) ? err(dbFailure(row.error)) : ok(row.value?.value || null);
        },
        write: (file, hash) => writeState(file, hash ?? ""),
      },
      stopping: () => state.stopping,
      interleave: () => rt.scheduler.runDueIndexes(),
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

  const recorded = (id: string) => async (outcome: Result<ExportCount, KestrelError>): Promise<Result<{ entries: number }, DeliveryError>> => {
    if (isErr(outcome) && state.stopping) return err(transientOnly(outcome.error, "index export"));
    const entry: ExportOutcome = isErr(outcome) ? { at: now(), entries: 0, error: outcome.error.message, skipped: false } : { at: now(), entries: outcome.value.entries, error: null, skipped: outcome.value.skipped === true };
    logged("could not record the outcome of an export", { id })(await writeState(id, JSON.stringify(entry)));
    if (isErr(outcome)) return err(transientOnly(outcome.error, "index export"));
    return ok({ entries: outcome.value.entries });
  };

  const exportIndexesNow: Delivery["exportIndexes"] = async () => recorded(INDEXES_OUTCOME)(await indexFiles.exportIndexes());
  const exportLlmsFullNow: Delivery["exportLlmsFull"] = async () => recorded(LLMS_FULL_OUTCOME)(await indexFiles.exportLlmsFull());

  return { filterFor, candidateOf, publishedExists, indexFiles, isOutcome, readOutcome, recorded, exportIndexesNow, exportLlmsFullNow };
}
