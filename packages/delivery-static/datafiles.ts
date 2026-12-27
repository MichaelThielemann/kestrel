import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { noteRead, unobserved, type ObservedRead } from "@michaelthielemann/kestrel/reads";
import { DATA_DIRECTORY, dataFileName, dataFilePath } from "./data-format.ts";
import { createDataItems, dataFilePieces, isDataFile, partsOf, type DataItems } from "./dataitems.ts";
import { createReadMedia } from "./datamedia.ts";
import type { DataSource } from "./dataplan.ts";
import { createFileComparison, storedNames, type FileComparison } from "./comparefiles.ts";
import { encodePieces, joined, nextTurn, sha256 } from "./encoding.ts";
import {
  createOwnedFiles,
  filesDigest,
  recordedDigest,
  stoppedFailure,
  type OwnedFilesConfig,
  type OwnedFilesDeps,
} from "./ownedfiles.ts";
import type { ChangeRow, DataExportFile, DeliveryError, ExportOutcome, StatusRow } from "./types.ts";
import { CHANGES, DATA_FILE, DATA_OUTCOME, MARKABLE, PATH_CHANGE, STATUS } from "./constants.ts";
import { failedOutcome, reasonText, reservedMatch, transientOnly } from "./helpers.ts";
import type { ExportCheck, RecordedOutcome } from "./exportfiles.ts";
import type { SeenPages } from "./indexes.ts";
import { dataState, mediaChange } from "./mediachanges.ts";
import type { Runtime } from "./runtime.ts";

export const DATA_CONTENT_TYPE = "application/json; charset=utf-8";

const READ_TRIES = 2;
const EXPORT_ROUNDS = 2;
const ANSWER_BYTES = 16 * 1024 * 1024;

interface Fingerprint {
  key: string;
  showsLaterChanges: boolean;
}

interface SettledRead {
  items: DataItems;
  key: string;
  reusable: boolean;
}

interface Answer {
  key: string;
  reusable: boolean;
  revision: string;
  bytes: number;
  files: Map<string, DataExportFile>;
  reads: ObservedRead[];
}

function deliveredChange(type: string): string {
  return `_delivered/${type}`;
}

/** The data files of the collections in `data.collections`: their export, the origin's answers and what asks for either. */
export interface Datafiles {
  /** The collections whose files show stored documents of `type`, or the paths of its pages. */
  showing: (type: string) => string[];
  /** The collections whose files show a path: of their own pages, of a referenced page or in rich text. */
  showingPaths: () => string[];
  exportDataNow: (type?: string) => Promise<Result<{ entries: number }, DeliveryError>>;
  /** Whether files of a collection or a locale outside the configuration are recorded. */
  leftovers: () => Promise<Result<boolean, DeliveryError>>;
  removeLeftovers: () => Promise<Result<void, DeliveryError>>;
  /** Compares the stored files with their records, see {@link createFileComparison}. */
  compare: () => Promise<Result<FileComparison, KestrelError>>;
  /** What the last export of each collection has to match while its files hold. */
  checks: () => Promise<Result<ExportCheck[], DeliveryError>>;
  /** The collections whose outcome is among `outcomes`. */
  among: (outcomes: ReadonlySet<string>) => string[];
  readOutcome: () => Promise<Result<ExportOutcome | null, DeliveryError>>;
  /** Gives a kept answer again until something it shows changes, and builds a new one from reads that begin after the call. A build already under way can miss a change its caller wants to show, so a caller that finds one waits for it and looks again. An answer is kept only when the newest change is older than its reads, because a second change within the same millisecond leaves no trace. */
  readData: (collection: string, file: string) => Promise<Result<DataExportFile | null, DeliveryError>>;
  /** The path a status row serves a file at. */
  servedAt: (row: Pick<StatusRow, "state" | "path"> | null) => string | null;
  /** Tells that a page of `type` started or stopped being served, or moved: asks for the files that show its path and marks the outputs that read them. */
  pageChanged: (type: string, docId: string, before: string | null, after: string | null) => Promise<void>;
  /** Warns about pages delivered below `/_data`, where they cannot be written again. */
  warnAboutPages: () => Promise<void>;
}

export function createDatafiles(rt: Runtime): Datafiles {
  const {
    config,
    content,
    site,
    blobs,
    db,
    logger,
    now,
    claimTtlMs,
    model,
    deliveredTypes,
    deliveredLocales,
    dependencies,
    data: sources,
    state,
  } = rt.env;
  const { siteRules, dbFailure, pagedRows, writeState, logged, recordingThrow, fileRecords } = rt.base;
  const records = fileRecords(DATA_FILE);
  const owned: OwnedFilesConfig = {
    directory: `${config.prefix}${DATA_DIRECTORY}`,
    contentType: DATA_CONTENT_TYPE,
    precompress: config.precompress,
    claimTtlMs,
  };
  const ownedDeps: OwnedFilesDeps = {
    blobs,
    logger,
    records,
    now,
    copiesReady: () => rt.copies.copiesReady(),
    stopping: () => state.stopping,
  };
  const files = createOwnedFiles(owned, ownedDeps);
  const answers = new Map<string, Answer>();
  const building = new Map<string, Promise<Result<Answer, DeliveryError>>>();
  const told = new Set<string>();
  const shaping = sha256(
    JSON.stringify({
      collections: config.data.collections,
      types: config.types,
      unlisted: config.unlistedPaths,
      prefixPrimary: config.prefixPrimary,
      fallback: config.fallback,
      precompress: config.precompress,
      model,
    }),
  );

  const readItems = createDataItems({
    content,
    site,
    leftOut: rt.env.leftOut,
    defaultLocale: model.defaultLocale,
    delivered: () => {
      const visitWaiting = rt.waitingpages.walk();
      return async (type, locale, ids) => {
        const paths = new Map<string, string>();
        const add = ({ docId, path }: { docId: string; path: string }): void => {
          if (reservedMatch(path, config.unlistedPaths) === undefined) paths.set(docId, path);
        };
        const addAll = async (pages: ReadonlyArray<{ docId: string; path: string }>): Promise<Result<void, never>> => {
          pages.forEach(add);
          return ok();
        };
        const waiting = await unobserved(() => visitWaiting(type, addAll, { locale, ids }));
        if (isErr(waiting)) return waiting;
        const listed = await pagedRows(
          {
            type,
            locale,
            state: { in: MARKABLE },
            path: { ne: null },
            ...(ids === undefined ? {} : { docId: { in: [...ids] } }),
          },
          (rows) => {
            for (const { docId, path } of rows) if (path !== null) add({ docId, path });
            return ok();
          },
        );
        return isErr(listed) ? listed : ok(paths);
      };
    },
    linkRules: (type) => (Object.hasOwn(config.types, type) ? siteRules(type) : undefined),
    unnamed: (collection, path) => {
      const field = `${collection}.${path}`;
      if (told.has(field)) return;
      told.add(field);
      logWarn(
        logger,
        `delivery/static: data.collections.${collection}.fields names ${JSON.stringify(path)}, which holds more than a plain value in at least one entry; the data file leaves it out there. Name its members, write ${path}[] for a list of plain values, or mark it with { whole: ${JSON.stringify(path)} }`,
        { collection, path },
      );
    },
    media: createReadMedia(rt.env, () => state.stopping),
    stopping: () => state.stopping,
  });

  const stateOf = (locale: string, revision: string): string => `${locale}:${revision}`;

  const names = (filter: (source: DataSource) => boolean): string[] =>
    [...sources].filter(([, source]) => filter(source)).map(([name]) => name);
  const showing = (type: string): string[] =>
    names((source) => source.types.includes(type) || source.pages.includes(type));
  const among = (outcomes: ReadonlySet<string>): string[] =>
    [...sources.keys()].filter((type) => outcomes.has(`${DATA_OUTCOME}${type}`));
  const showingPaths = (): string[] => names((source) => source.pages.length > 0 || source.linked);

  const comparedPages = (source: DataSource): readonly string[] =>
    source.media.length > 0 ? [] : source.linked ? deliveredTypes : source.pages;
  const seenBy =
    (source: DataSource) =>
    (pages: SeenPages): string =>
      sha256(JSON.stringify(comparedPages(source).map((type) => [type, pages.paths.get(type) ?? ""])));

  const fingerprint = async (source: DataSource): Promise<Result<Fingerprint, DeliveryError>> => {
    const at = now();
    const types = [...new Set([...source.types, ...(source.linked ? deliveredTypes : [])])];
    const parts: unknown[] = [shaping];
    let newest = 0;
    for (const type of types) {
      const page = await unobserved(() => content.list(type, {}, { sort: { updatedAt: "desc" }, limit: 1 }));
      if (isErr(page)) return err(transientOnly(page.error, "content@1"));
      const updatedAt = page.value.items[0]?.updatedAt ?? 0;
      newest = Math.max(newest, updatedAt);
      parts.push([type, page.value.total, updatedAt]);
    }
    if (source.pages.length > 0) {
      const delivered = await db.count(STATUS, { type: { in: source.pages }, state: { in: MARKABLE } });
      if (isErr(delivered)) return err(dbFailure(delivered.error));
      parts.push(delivered.value);
      const recovered = await rt.exportfiles.hasRecovered();
      if (isErr(recovered)) return recovered;
      for (const waiting of recovered.value
        ? []
        : [{}, { state: { in: ["draft", "error"] }, path: null, staleAttempts: { lt: dependencies.maxAttempts } }]) {
        const rows = await db.count(STATUS, { type: { in: source.pages }, ...waiting });
        if (isErr(rows)) return err(dbFailure(rows.error));
        parts.push(rows.value);
      }
    }
    const last = await db.findMany<ChangeRow>(
      CHANGES,
      {
        type: {
          in: [
            ...types,
            ...source.pages.map(deliveredChange),
            ...(source.linked ? [PATH_CHANGE] : []),
            ...(source.media.length > 0 ? [mediaChange(source.plan.type)] : []),
          ],
        },
      },
      { sort: { id: "desc" }, limit: 1 },
    );
    if (isErr(last)) return err(dbFailure(last.error));
    parts.push(last.value.items[0]?.id ?? "");
    if (source.media.length > 0) {
      const written = await rt.exportfiles.readRecorded(`${DATA_OUTCOME}${source.plan.type}`);
      if (isErr(written)) return written;
      parts.push(written.value?.files ?? "");
    }
    return ok({ key: JSON.stringify(parts), showsLaterChanges: newest < at });
  };

  const readSettled = async (source: DataSource, locale: string): Promise<Result<SettledRead, DeliveryError>> => {
    for (let tries = 1; ; tries++) {
      const before = await fingerprint(source);
      if (isErr(before)) return before;
      const items = await readItems(source, locale);
      if (isErr(items)) return err(transientOnly(items.error, "data file"));
      const after = await fingerprint(source);
      if (isErr(after)) return after;
      const same = after.value.key === before.value.key;
      if (same || tries >= READ_TRIES)
        return ok({ items: items.value, key: before.value.key, reusable: same && before.value.showsLaterChanges });
    }
  };

  const filesOf = (
    source: DataSource,
    locale: string,
    { lines, revision }: DataItems,
  ): Array<{ name: string; pieces: Iterable<string> }> => {
    const { type, itemsPerFile } = source.plan;
    const parts = partsOf(itemsPerFile, lines);
    return parts.map((part, index) => ({
      name: dataFileName(locale, index + 1),
      pieces: dataFilePieces({ collection: type, locale, total: lines.length, files: parts.length, revision }, part),
    }));
  };

  const partOf = (
    file: string,
    among: readonly string[] = deliveredLocales,
  ): { locale: string; part: number } | undefined => {
    for (const locale of among) {
      if (dataFileName(locale) === file) return { locale, part: 1 };
      const stem = dataFileName(locale).slice(0, -".json".length);
      const part = file.startsWith(`${stem}.`) ? Number(file.slice(stem.length + 1, -".json".length)) : Number.NaN;
      if (Number.isSafeInteger(part) && part > 1 && dataFileName(locale, part) === file) return { locale, part };
    }
    return undefined;
  };

  const partIn = (type: string, name: string): { locale: string; part: number } | undefined =>
    name.startsWith(`${type}/`) ? partOf(name.slice(type.length + 1)) : undefined;

  const presentNames = async (type: string): Promise<Result<string[], DeliveryError>> => {
    const recorded = await records.all();
    if (isErr(recorded)) return err(transientOnly(recorded.error, "data export"));
    const stored = await storedNames(blobs, owned.directory, `${type}/`);
    if (isErr(stored)) return err(transientOnly(stored.error, "blobstore@1"));
    return ok([...new Set([...recorded.value.keys(), ...stored.value])]);
  };

  type Written = { hashes: Array<[name: string, hash: string]>; again: boolean };

  const write = async (
    source: DataSource,
    locale: string,
    items: DataItems,
    present: readonly string[],
  ): Promise<Result<Written, DeliveryError>> => {
    const { type } = source.plan;
    const parts = filesOf(source, locale, items);
    const out: Written = { hashes: [], again: false };
    for (const { name, pieces } of [...parts].reverse()) {
      const written = await files.put(`${type}/${name}`, pieces, "");
      if (isErr(written)) return err(transientOnly(written.error, "data export"));
      const { stored, bytes, hash, again } = written.value;
      out.hashes.push([`${type}/${name}`, hash]);
      out.again ||= again;
      if (stored && bytes > config.data.warnBytes) {
        logWarn(
          logger,
          `delivery/static: the data file ${DATA_DIRECTORY}${type}/${name} has ${bytes} bytes, more than data.warnBytes (${config.data.warnBytes}); data.collections.${type}.itemsPerFile splits it`,
          { file: `${DATA_DIRECTORY}${type}/${name}`, bytes, entries: items.lines.length },
        );
      }
    }
    for (const name of present) {
      const part = partIn(type, name);
      if (part?.locale !== locale || part.part <= parts.length) continue;
      const removed = await files.discard(name);
      if (isErr(removed)) return err(transientOnly(removed.error, "data export"));
    }
    return ok(out);
  };

  const exportCollection = (
    source: DataSource,
  ): Promise<Result<{ entries: number; key: string; files: string; states: Set<string> }, DeliveryError>> =>
    files.locked(async () => {
      for (let round = 1; ; round++) {
        let entries = 0;
        let key: string | undefined;
        let again = false;
        const hashes: Written["hashes"] = [];
        const states = new Set<string>();
        const present = await presentNames(source.plan.type);
        if (isErr(present)) return present;
        for (const locale of deliveredLocales) {
          if (state.stopping) return err(stoppedFailure());
          const read = await readSettled(source, locale);
          if (isErr(read)) return read;
          key ??= read.value.key;
          entries += read.value.items.lines.length;
          const written = await write(source, locale, read.value.items, present.value);
          if (isErr(written)) return written;
          hashes.push(...written.value.hashes);
          states.add(stateOf(locale, read.value.items.revision));
          again ||= written.value.again;
          const answer = `${source.plan.type}/${locale}`;
          if (answers.get(answer)?.revision !== read.value.items.revision) answers.delete(answer);
        }
        const after = await fingerprint(source);
        if (isErr(after)) return after;
        if ((after.value.key === key && !again) || round >= EXPORT_ROUNDS)
          return ok({ entries, key: key ?? "", files: filesDigest(hashes), states });
      }
    }, source.plan.type);

  const configured = (name: string): boolean => {
    const at = name.indexOf("/");
    return sources.has(name.slice(0, at)) && partOf(name.slice(at + 1)) !== undefined;
  };

  const leftovers = async (): Promise<Result<boolean, DeliveryError>> => {
    const recorded = await records.all();
    return isErr(recorded)
      ? err(transientOnly(recorded.error, "data export"))
      : ok(![...recorded.value.keys()].every(configured));
  };

  const removeLeftovers = async (): Promise<Result<void, DeliveryError>> => {
    const removed = await files.removeOthers(configured);
    return isErr(removed) ? err(transientOnly(removed.error, "data export")) : ok();
  };

  const isNameOfAnExport = (name: string): boolean => {
    const at = name.indexOf("/");
    return (
      Object.hasOwn(model.types, name.slice(0, at)) &&
      partOf(name.slice(at + 1), [...deliveredLocales, ""]) !== undefined
    );
  };

  const compare = createFileComparison(owned, ownedDeps, {
    isWritten: configured,
    isOwn: isDataFile,
    names: async () => {
      const stored = await storedNames(blobs, owned.directory);
      return isErr(stored) ? stored : ok([...stored.value].filter(isNameOfAnExport));
    },
    writtenAtStart: true,
  });

  const exportOne = async (type: string, source: DataSource): Promise<Result<{ entries: number }, DeliveryError>> => {
    const startedAt = now();
    const begun = performance.now();
    const id = `${DATA_OUTCOME}${type}`;
    const msSoFar = (): number => Math.ceil(performance.now() - begun);
    const record = async (outcome: ExportOutcome & Partial<RecordedOutcome>): Promise<void> =>
      logged("could not record the outcome of a data export", { collection: type })(
        await writeState(id, JSON.stringify(outcome)),
      );
    const recordFailed = async (failed: DeliveryError): Promise<void> => {
      const ms = msSoFar();
      const last = await rt.exportfiles.readRecorded(id);
      await record({
        ...failedOutcome(now(), failed),
        startedAt,
        ms,
        files: isErr(last) ? null : (last.value?.files ?? null),
      });
    };
    const pages =
      comparedPages(source).length === 0 ? ok(null) : await rt.exportfiles.indexFiles.seen(comparedPages(source));
    const exported = isErr(pages)
      ? err(transientOnly(pages.error, "data export"))
      : await recordingThrow(() => exportCollection(source), recordFailed);
    if (isErr(exported)) {
      if (!state.stopping) await recordFailed(exported.error);
      return exported;
    }
    const ms = msSoFar();
    const seen = isErr(pages) || pages.value === null ? null : seenBy(source)(pages.value);
    await record({
      at: now(),
      entries: exported.value.entries,
      error: null,
      skipped: false,
      startedAt,
      ms,
      key: exported.value.key,
      seen,
      files: exported.value.files,
    });
    const marked = source.media.length > 0 ? await rt.dependents.markBehind(type, exported.value.states) : ok();
    if (isErr(marked))
      return err(
        failure(
          "TRANSIENT",
          `delivery/static: wrote the data files of ${type}, but could not mark the pages that show them in another state${reasonText(marked.error)}; the next export marks them`,
          { cause: marked.error },
        ),
      );
    return ok({ entries: exported.value.entries });
  };

  const exportDataNow = async (type?: string): Promise<Result<{ entries: number }, DeliveryError>> => {
    if (state.stopping) return err(stoppedFailure());
    const removed = await removeLeftovers();
    let failed: DeliveryError | null = isErr(removed) ? removed.error : null;
    let entries = 0;
    for (const [name, source] of sources) {
      if (type !== undefined && name !== type) continue;
      const exported = await exportOne(name, source);
      if (isErr(exported)) failed ??= exported.error;
      else entries += exported.value.entries;
    }
    return failed === null ? ok({ entries }) : err(failed);
  };

  const checks = async (): Promise<Result<ExportCheck[], DeliveryError>> => {
    const recorded = await records.all();
    if (isErr(recorded)) return err(transientOnly(recorded.error, "data export"));
    const out: ExportCheck[] = [];
    for (const [type, source] of sources) {
      if (source.media.length > 0) {
        out.push({ id: `${DATA_OUTCOME}${type}`, key: "", stored: null, seen: null });
        continue;
      }
      const current = await fingerprint(source);
      if (isErr(current)) return current;
      const stored = recordedDigest([...recorded.value].filter(([name]) => partIn(type, name) !== undefined));
      out.push({
        id: `${DATA_OUTCOME}${type}`,
        key: current.value.key,
        stored,
        seen: comparedPages(source).length === 0 ? null : seenBy(source),
      });
      await nextTurn();
    }
    return ok(out);
  };

  const readOutcome = async (): Promise<Result<ExportOutcome | null, DeliveryError>> => {
    const ran: ExportOutcome[] = [];
    for (const name of sources.keys()) {
      const one = await rt.exportfiles.readOutcome(`${DATA_OUTCOME}${name}`);
      if (isErr(one)) return one;
      if (one.value !== null)
        ran.push({ ...one.value, error: one.value.error === null ? null : `${name}: ${one.value.error}` });
    }
    if (ran.length === 0) return ok(null);
    const failed = ran.find(({ error }) => error !== null);
    return ok({
      at: Math.max(...ran.map(({ at }) => at)),
      entries: ran.reduce((sum, { entries }) => sum + entries, 0),
      error: failed?.error ?? null,
      ...(failed?.reason === undefined ? {} : { reason: failed.reason }),
      skipped: false,
    });
  };

  const buildAnswer = async (
    source: DataSource,
    locale: string,
    id: string,
  ): Promise<Result<Answer, DeliveryError>> => {
    const read = await readSettled(source, locale);
    if (isErr(read)) return read;
    const { items, key, reusable } = read.value;
    const answer: Answer = { key, reusable, revision: items.revision, bytes: 0, files: new Map(), reads: items.reads };
    for (const { name, pieces } of filesOf(source, locale, items)) {
      const encoded = await encodePieces(pieces, () => state.stopping);
      if (encoded === null) return err(stoppedFailure());
      const body = await joined(encoded.parts);
      answer.bytes += body.byteLength;
      answer.files.set(name, { name, data: body, contentType: DATA_CONTENT_TYPE, sha256: encoded.hash });
    }
    answers.delete(id);
    if (!reusable) return ok(answer);
    let kept = answer.bytes;
    for (const [other, { bytes }] of [...answers].reverse()) {
      kept += bytes;
      if (kept > ANSWER_BYTES) answers.delete(other);
    }
    answers.set(id, answer);
    return ok(answer);
  };

  const knownAnswer = async (source: DataSource, id: string): Promise<Result<Answer | null, DeliveryError>> => {
    const current = await fingerprint(source);
    if (isErr(current)) return current;
    const known = answers.get(id);
    if (known?.key !== current.value.key) return ok(null);
    answers.delete(id);
    answers.set(id, known);
    return ok(known);
  };

  const answerOf = async (source: DataSource, locale: string): Promise<Result<Answer, DeliveryError>> => {
    const id = `${source.plan.type}/${locale}`;
    let known = await knownAnswer(source, id);
    if (isErr(known)) return known;
    const underWay = building.get(id);
    if (known.value === null && underWay !== undefined) {
      await underWay;
      known = await knownAnswer(source, id);
      if (isErr(known)) return known;
    }
    if (known.value !== null) return ok(known.value);
    const begun = building.get(id) ?? buildAnswer(source, locale, id).finally(() => building.delete(id));
    building.set(id, begun);
    return begun;
  };

  const readData = async (collection: string, file: string): Promise<Result<DataExportFile | null, DeliveryError>> => {
    const source = sources.get(collection);
    const part = partOf(file);
    if (source === undefined || part === undefined) return ok(null);
    for (const type of [
      ...source.types,
      ...source.pages.map(deliveredChange),
      ...(source.media.length > 0 ? [mediaChange(collection)] : []),
    ])
      noteRead({ kind: "type", type });
    const answer = await answerOf(source, part.locale);
    if (isErr(answer)) return answer;
    if (source.media.length > 0)
      noteRead({ kind: "document", type: dataState(collection), id: stateOf(part.locale, answer.value.revision) });
    for (const read of answer.value.reads) noteRead(read);
    return ok(answer.value.files.get(file) ?? null);
  };

  const servedAt = (row: Pick<StatusRow, "state" | "path"> | null): string | null =>
    row !== null && MARKABLE.includes(row.state) ? row.path : null;

  const pageChanged = async (
    type: string,
    docId: string,
    before: string | null,
    after: string | null,
  ): Promise<void> => {
    const shown = names((source) => source.pages.includes(type));
    if (before === after || shown.length === 0) return;
    logged("could not request the data files that show a page, the recovery pass does", { type, docId })(
      await rt.scheduler.requestData(shown),
    );
    const marked = await rt.dependents.markReaders(deliveredChange(type), [docId]);
    if (isErr(marked))
      logger.error("delivery/static: could not mark the outputs that show the entries of a page's collection", {
        type,
        docId,
        ...errorData(marked.error),
      });
  };

  const warnAboutPages = async (): Promise<void> => {
    if (sources.size === 0) return;
    const root = `/${DATA_DIRECTORY.slice(0, -1)}`;
    const rows = await db.findMany<StatusRow>(STATUS, {
      path: { like: `${root}%` },
      state: { in: [...MARKABLE, "withheld"] },
    });
    if (isErr(rows)) return;
    for (const row of rows.value.items) {
      if (row.path === null || reservedMatch(row.path, [root]) === undefined) continue;
      logWarn(
        logger,
        `delivery/static: ${row.type}/${row.docId} is delivered at ${row.path}, but ${root} belongs to the data files (${dataFilePath([...sources.keys()][0] ?? "", deliveredLocales[0] ?? "")}); its next render fails with "path ${row.path} is reserved", so give the page another address`,
        { type: row.type, docId: row.docId, locale: row.locale, path: row.path },
      );
    }
  };

  return {
    showing,
    showingPaths,
    exportDataNow,
    removeLeftovers,
    leftovers,
    compare,
    checks,
    among,
    readOutcome,
    readData,
    servedAt,
    pageChanged,
    warnAboutPages,
  };
}
