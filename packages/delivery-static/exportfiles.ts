import { randomUUID } from "node:crypto";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { nextTurn, sha256 } from "./encoding.ts";
import { createIndexFiles, type ExportCount, type IndexCandidate, type SeenPages } from "./indexes.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Delivery, DeliveryError, ExportOutcome, PagesWithoutText, StateRow, StatusRow } from "./types.ts";
import {
  APPLIED_OPTIONS,
  INDEXES_OUTCOME,
  INDEXES_REQUESTED,
  LLMS_FULL_OUTCOME,
  MARKABLE,
  PENDING_OPTIONS,
  SEARCH_FILE,
  SEARCH_OUTCOME,
  STATE,
  STATUS,
} from "./constants.ts";
import { failedOutcome, hashesOf, keyFor, sourceOf, transientOnly } from "./helpers.ts";
import { EARLIER_EXPORT_ERROR } from "./leftfiles.ts";
import { deliveryReasonOf } from "./reasons.ts";
import type { Runtime } from "./runtime.ts";
import { countWithoutText, recordedWithoutText, type WithoutText } from "./withouttext.ts";

/** The stored outcome of an export, with what tells whether its files still hold. */
export interface RecordedOutcome extends ExportOutcome {
  startedAt: number;
  /** How long an export of data files took; 0 for another export and in an outcome without it. */
  ms: number;
  /** Names the last request and the configuration the export ran with, except the options that are recorded on their own. */
  key: string | null;
  /** The digest of the rendered pages it read. */
  seen: string | null;
  /** The digest of the files it wrote; of a data export that failed, of those the last one that succeeded wrote. */
  files: string | null;
  /** Whether this export or one before it succeeded without being skipped. */
  wrote: boolean;
  /** Whether this export or one before it listed rendered pages only. */
  recovered: boolean;
  /** The pages the file of the last llms-full.txt export that succeeded lists without their text. */
  pagesWithoutText: WithoutText;
}

/** What the last outcome of an export has to match while its files hold. */
export interface ExportCheck {
  /** The state row of the outcome. */
  id: string;
  key: string;
  /** `recordedDigest` of the files; `null` makes the export due, as for data files that show files of the media library, which only an export can compare. */
  stored: string | null;
  /** What the files depend on of the rendered pages; `null` when nothing. */
  seen: ((pages: SeenPages) => string) | null;
}

interface OwnExport {
  id: string;
  writes: "indexes" | "llmsFull" | "search";
  sees: "list" | "html";
  on: boolean;
  options: string;
  unrecorded: string;
}

export function createExportfiles(rt: Runtime) {
  const {
    config,
    content,
    blobs,
    db,
    logger,
    now,
    dependencies,
    model,
    locales,
    siteUrl,
    robots,
    deliveredTypes,
    deliveredLocales,
    claimTtlMs,
    searchCollections,
    state,
  } = rt.env;
  const { siteRules, dbFailure, pagedRows, logged, recordingThrow, writeState, fileRecords, indexFileRecords } =
    rt.base;

  const filterFor = (type: string): Filter => siteRules(type).filter;

  const htmlKeyOf = (row: StatusRow, path: string): string => {
    const recordedHtml = row.writtenKeys?.html;
    return recordedHtml !== undefined && rt.removal.underPath(recordedHtml, path)
      ? recordedHtml
      : keyFor(config.prefix, path, "html");
  };

  const candidateOf = (row: StatusRow, path: string, rowState: "live" | "error"): IndexCandidate => ({
    rowId: row.id,
    type: row.type,
    docId: row.docId,
    locale: row.locale,
    path,
    state: rowState,
    htmlKey: htmlKeyOf(row, path),
    version: String(row.version),
    source: String(sourceOf(row) ?? `version ${row.version}`),
    ...(row.version === null
      ? {}
      : { revision: `${row.version}.${state.outputWrites.get(htmlKeyOf(row, path))?.count ?? 0}` }),
    htmlHashes: hashesOf(row)?.[htmlKeyOf(row, path)],
    writtenFor: () => state.outputWrites.get(htmlKeyOf(row, path))?.rowId,
    html: async () => {
      const blob = await blobs.get(htmlKeyOf(row, path));
      if (isErr(blob)) return err(transientOnly(blob.error, "blobstore@1"));
      return ok(blob.value ? { text: new TextDecoder().decode(blob.value), hash: sha256(blob.value) } : null);
    },
  });

  const indexFiles = createIndexFiles(
    {
      siteUrl,
      sitemap: config.sitemap,
      robots,
      llms: config.llms,
      search: { ...config.search, collections: searchCollections },
      unlistedPaths: config.unlistedPaths,
      prefix: config.prefix,
      precompress: config.precompress,
      claimTtlMs,
    },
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
      candidates: () => {
        const visitWaiting = rt.waitingpages.walk();
        return async (type, visit) => {
          const waiting = await visitWaiting(type, visit);
          if (isErr(waiting)) return waiting;
          return pagedRows(
            { type, state: { in: MARKABLE }, path: { ne: null }, locale: { in: deliveredLocales } },
            async (rows) => {
              const page: IndexCandidate[] = [];
              for (const row of rows)
                if (row.path !== null && (row.state === "live" || row.state === "error"))
                  page.push(candidateOf(row, row.path, row.state));
              const visited = await visit(page);
              if (isErr(visited)) return err(transientOnly(visited.error, "index export"));
              return ok();
            },
          );
        };
      },
      publishedExists: () => rt.orphans.publishedWithoutRow("withheld"),
      hasWritten: (writes) => hasWritten({ indexes: INDEXES_OUTCOME, search: SEARCH_OUTCOME }[writes]),
      records: indexFileRecords(),
      stopping: () => state.stopping,
      interleave: () => rt.scheduler.runDueIndexes(),
      locales: deliveredLocales,
      searchRecords: fileRecords(SEARCH_FILE),
      onSearchBehind: async () =>
        logged(
          "could not request a search index export after pages were taken out of it",
          {},
        )(await rt.scheduler.requestSearchIndex()),
    },
  );

  const isOutcome = (value: unknown): value is Omit<ExportOutcome, "skipped"> & { [name: string]: unknown } =>
    isRecord(value) &&
    typeof value.at === "number" &&
    typeof value.entries === "number" &&
    (value.error === null || typeof value.error === "string");

  const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

  const readRecorded = async (id: string): Promise<Result<RecordedOutcome | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      const wrote = isOutcome(parsed) && (parsed.wrote === true || (parsed.error === null && parsed.skipped !== true));
      const reason = isOutcome(parsed) ? deliveryReasonOf(parsed.reason) : null;
      return ok(
        isOutcome(parsed)
          ? {
              at: parsed.at,
              entries: parsed.entries,
              error:
                parsed.error === null || typeof parsed.startedAt === "number" ? parsed.error : EARLIER_EXPORT_ERROR,
              ...(reason === null ? {} : { reason }),
              skipped: parsed.skipped === true,
              ms: typeof parsed.ms === "number" ? parsed.ms : 0,
              startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
              key: textOf(parsed.key),
              seen: textOf(parsed.seen),
              files: textOf(parsed.files),
              wrote,
              recovered: typeof parsed.recovered === "boolean" ? parsed.recovered : wrote,
              pagesWithoutText: recordedWithoutText(parsed.pagesWithoutText),
            }
          : null,
      );
    } catch {
      return ok(null);
    }
  };

  const hasWritten = async (id: string): Promise<Result<boolean, DeliveryError>> => {
    const last = await readRecorded(id);
    return isErr(last) ? last : ok(last.value?.wrote === true);
  };

  let recovered = false;
  const hasRecovered = async (): Promise<Result<boolean, DeliveryError>> => {
    if (recovered) return ok(true);
    const last = await readRecorded(INDEXES_OUTCOME);
    if (isErr(last)) return last;
    recovered = last.value?.recovered === true;
    return ok(recovered);
  };

  const forgetRecovered = async (): Promise<Result<void, DeliveryError>> => {
    recovered = false;
    const last = await readRecorded(INDEXES_OUTCOME);
    if (isErr(last)) return last;
    return last.value?.recovered === true
      ? writeState(
          INDEXES_OUTCOME,
          JSON.stringify({ ...last.value, pagesWithoutText: [], key: undefined, recovered: false }),
        )
      : ok();
  };

  const awaitsFirstRender = async (): Promise<boolean> => {
    const waiting = await db.count(STATUS, {
      type: { in: deliveredTypes },
      state: { in: ["draft", "error"] },
      path: null,
      pendingRemoval: null,
      staleToken: { ne: null },
      staleAttempts: { lt: dependencies.maxAttempts },
    });
    return isErr(waiting) || waiting.value > 0;
  };

  const readOutcome = async (id: string): Promise<Result<ExportOutcome | null, DeliveryError>> => {
    const read = await readRecorded(id);
    if (isErr(read) || read.value === null) return isErr(read) ? read : ok(null);
    const { at, entries, error, reason, skipped } = read.value;
    const withoutText =
      id === LLMS_FULL_OUTCOME && config.llms.full ? countWithoutText(read.value.pagesWithoutText) : 0;
    return ok({
      at,
      entries,
      error,
      ...(reason === undefined ? {} : { reason }),
      skipped,
      ...(withoutText === 0 ? {} : { withoutText }),
    });
  };

  const readWithoutText = async (type: string): Promise<Result<PagesWithoutText, DeliveryError>> => {
    const last = config.llms.full ? await readRecorded(LLMS_FULL_OUTCOME) : ok(null);
    return isErr(last) ? last : ok(last.value?.pagesWithoutText.get(type) ?? { total: 0, outputs: [] });
  };

  const unlisted = [...new Set(config.unlistedPaths)].sort();
  const turnedOff = (entry: OwnExport): OwnExport => (entry.on ? entry : { ...entry, options: "", unrecorded: "" });
  const indexesExport: OwnExport = {
    id: INDEXES_OUTCOME,
    writes: "indexes",
    sees: "list",
    on: true,
    options: JSON.stringify({ unlisted }),
    unrecorded: JSON.stringify({ unlisted: [] }),
  };
  const llmsFullExport = turnedOff({
    ...indexesExport,
    id: LLMS_FULL_OUTCOME,
    writes: "llmsFull",
    sees: "html",
    on: config.llms.full,
  });
  const searchExport = turnedOff({
    id: SEARCH_OUTCOME,
    writes: "search",
    sees: "html",
    on: config.search.enabled,
    options: JSON.stringify({
      unlisted,
      maxTextChars: config.search.maxTextChars,
      ...(searchCollections.length === 0 ? {} : { collections: searchCollections }),
    }),
    unrecorded: "",
  });
  const ownExports = [indexesExport, llmsFullExport, searchExport];

  const isApplied = async ({ id, options, unrecorded }: OwnExport): Promise<Result<boolean, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: `${APPLIED_OPTIONS}${id}` });
    if (isErr(row)) return err(dbFailure(row.error));
    return ok((row.value?.value ?? unrecorded) === options);
  };

  const recordApplied = async (entry: OwnExport): Promise<Result<void, DeliveryError>> => {
    const before = await isApplied(entry);
    if (isErr(before)) return before;
    return before.value ? ok() : writeState(`${APPLIED_OPTIONS}${entry.id}`, entry.options);
  };

  const llms = { ...config.llms, full: undefined };
  const shaping = JSON.stringify({
    siteUrl,
    sitemap: config.sitemap,
    robots,
    llms,
    types: config.types,
    locales: deliveredLocales,
    defaultLocale: model.defaultLocale,
    fallback: config.fallback,
  });

  const exportKeys = async (): Promise<Result<Record<OwnExport["writes"], string>, DeliveryError>> => {
    const requested = await db.findOne<StateRow>(STATE, { id: INDEXES_REQUESTED });
    if (isErr(requested)) return err(dbFailure(requested.error));
    const header = await indexFiles.header();
    if (isErr(header)) return err(transientOnly(header.error, "index export"));
    const asked = [shaping, requested.value?.value, requested.value?.updatedAt];
    const headed = sha256(JSON.stringify([...asked, header.value]));
    return ok({ indexes: headed, llmsFull: headed, search: sha256(JSON.stringify(asked)) });
  };

  const recorded =
    (id: string, began: { startedAt: number; key?: string }) =>
    async (outcome: Result<ExportCount, KestrelError>): Promise<Result<{ entries: number }, DeliveryError>> => {
      if (isErr(outcome) && state.stopping) return err(transientOnly(outcome.error, "index export"));
      const ran = ownExports.find((candidate) => candidate.id === id && candidate.on);
      if (ran !== undefined && !isErr(outcome) && outcome.value.skipped !== true)
        logged("could not record the options of an export, the next index export repeats it", { id })(
          await recordApplied(ran),
        );
      const entry: ExportOutcome = isErr(outcome)
        ? failedOutcome(now(), outcome.error)
        : { at: now(), entries: outcome.value.entries, error: null, skipped: outcome.value.skipped === true };
      const { seen, files, waiting = false } = isErr(outcome) ? {} : outcome.value;
      const wrote = entry.error === null && !entry.skipped;
      const isComplete = wrote && !waiting && (id !== INDEXES_OUTCOME || recovered || !(await awaitsFirstRender()));
      const last = isComplete ? ok(null) : await readRecorded(id);
      const before = isErr(last) ? null : last.value;
      const pagesWithoutText = (isErr(outcome) ? before?.pagesWithoutText : outcome.value.withoutText) ?? [];
      logged("could not record the outcome of an export", { id })(
        await writeState(
          id,
          JSON.stringify({
            ...entry,
            ...began,
            seen,
            files,
            wrote: wrote || before?.wrote === true,
            recovered: isComplete || before?.recovered === true,
            pagesWithoutText: [...pagesWithoutText],
          }),
        ),
      );
      return isErr(outcome)
        ? err(transientOnly(outcome.error, "index export"))
        : ok({ entries: outcome.value.entries });
    };

  const run = async (
    { id, writes }: OwnExport,
    write: () => Promise<Result<ExportCount, KestrelError>>,
  ): Promise<Result<{ entries: number }, DeliveryError>> => {
    const startedAt = now();
    const keys = await exportKeys();
    await nextTurn();
    if (isErr(keys)) return recorded(id, { startedAt })(keys);
    const record = recorded(id, { startedAt, key: keys.value[writes] });
    return record(await recordingThrow(write, (failed) => record(err(failed))));
  };

  const runWithNewOptions = async (indexesWritten: boolean): Promise<Result<void, DeliveryError>> => {
    let failed: DeliveryError | null = null;
    for (const entry of ownExports) {
      if (entry.id === INDEXES_OUTCOME) continue;
      const current = await isApplied(entry);
      if (!isErr(current) && current.value) continue;
      if (!isErr(current) && !entry.on && !indexesWritten) continue;
      const write = (): Promise<Result<ExportCount, KestrelError>> =>
        entry.id === SEARCH_OUTCOME ? indexFiles.exportSearchIndex(true) : indexFiles.exportLlmsFull(true);
      const exported: Result<unknown, DeliveryError> = isErr(current)
        ? current
        : entry.on
          ? await run(entry, write)
          : await recordApplied(entry);
      if (isErr(exported)) failed ??= exported.error;
    }
    return failed === null ? ok() : err(failed);
  };

  const notePending = async (): Promise<Result<void, DeliveryError>> => {
    for (const entry of ownExports) {
      const current = await isApplied(entry);
      if (isErr(current)) return current;
      if (current.value) continue;
      const noted = await writeState(`${APPLIED_OPTIONS}${entry.id}`, PENDING_OPTIONS);
      if (isErr(noted)) return noted;
    }
    return ok();
  };

  const exportIndexesNow: Delivery["exportIndexes"] = () =>
    run(indexesExport, async () => {
      const noted = await notePending();
      if (isErr(noted)) return noted;
      await nextTurn();
      const written = await indexFiles.exportIndexes();
      await nextTurn();
      const repeated = await runWithNewOptions(!isErr(written));
      const removed = await rt.datafiles.removeLeftovers();
      const after = isErr(repeated) ? repeated : removed;
      return isErr(after) && !isErr(written) ? after : written;
    });

  const exportLlmsFullNow: Delivery["exportLlmsFull"] = () => run(llmsFullExport, () => indexFiles.exportLlmsFull());

  const exportSearchIndexNow: Delivery["exportSearchIndex"] = () =>
    run(searchExport, () => indexFiles.exportSearchIndex());

  const recordIndexesRequest = async (): Promise<Result<void, DeliveryError>> =>
    writeState(INDEXES_REQUESTED, randomUUID());

  const optionsChanged = async (): Promise<Result<boolean, DeliveryError>> => {
    for (const entry of ownExports) {
      const current = await isApplied(entry);
      if (isErr(current)) return current;
      if (!current.value) return ok(true);
    }
    return ok(false);
  };

  const ownChecks = async (): Promise<Result<ExportCheck[], DeliveryError>> => {
    const keys = await exportKeys();
    if (isErr(keys)) return keys;
    await nextTurn();
    const stored = await indexFiles.digests();
    if (isErr(stored)) return err(transientOnly(stored.error, "index export"));
    return ok(
      ownExports
        .filter(({ on }) => on)
        .map(({ id, writes, sees }) => ({
          id,
          key: keys.value[writes],
          stored: stored.value[writes],
          seen: (pages) => pages[sees],
        })),
    );
  };

  const verified = new Map<string, { seen: string | null; at: number }>();

  const changedPages = async (
    open: ReadonlyArray<{ id: string; last: RecordedOutcome; seen: (pages: SeenPages) => string }>,
    rowsRemoved: boolean,
  ): Promise<Result<string[], DeliveryError>> => {
    if (open.length === 0) return ok([]);
    const at = now();
    const settled = await hasRecovered();
    if (isErr(settled)) return settled;
    if (!rowsRemoved && settled.value) {
      const since = Math.min(
        ...open.map(({ id, last }) =>
          Math.max(last.startedAt, verified.get(id)?.seen === last.seen ? (verified.get(id)?.at ?? 0) : 0),
        ),
      );
      const newer = await db.findMany<StatusRow>(STATUS, { updatedAt: { gte: since - claimTtlMs } }, { limit: 1 });
      if (isErr(newer)) return err(dbFailure(newer.error));
      if (newer.value.items.length === 0) return ok([]);
    }
    const pages = await indexFiles.seen();
    if (isErr(pages)) return err(transientOnly(pages.error, "index export"));
    const changed = open.filter(({ last, seen }) => last.seen !== seen(pages.value)).map(({ id }) => id);
    for (const { id, last } of open) if (!changed.includes(id)) verified.set(id, { seen: last.seen, at });
    return ok(changed);
  };

  const outdated = async (rowsRemoved: boolean): Promise<Result<ReadonlySet<string>, DeliveryError>> => {
    const due = new Set<string>();
    const options = await optionsChanged();
    if (isErr(options)) return options;
    if (options.value) due.add(INDEXES_OUTCOME);
    const own = await ownChecks();
    if (isErr(own)) return own;
    const data = await rt.datafiles.checks();
    if (isErr(data)) return data;
    const open: Array<{ id: string; last: RecordedOutcome; seen: (pages: SeenPages) => string }> = [];
    for (const { id, key, stored, seen } of [...own.value, ...data.value]) {
      await nextTurn();
      const last = await readRecorded(id);
      if (isErr(last)) return last;
      if (
        last.value === null ||
        last.value.error !== null ||
        last.value.key !== key ||
        last.value.files === null ||
        last.value.files !== stored
      )
        due.add(id);
      else if (seen !== null) open.push({ id, last: last.value, seen });
    }
    const changed = await changedPages(open, rowsRemoved);
    if (isErr(changed)) return changed;
    for (const id of changed.value) due.add(id);
    return ok(due);
  };

  return {
    filterFor,
    htmlKeyOf,
    candidateOf,
    indexFiles,
    isOutcome,
    readRecorded,
    hasRecovered,
    forgetRecovered,
    readOutcome,
    readWithoutText,
    recorded,
    exportIndexesNow,
    exportLlmsFullNow,
    exportSearchIndexNow,
    recordIndexesRequest,
    optionsChanged,
    outdated,
  };
}
