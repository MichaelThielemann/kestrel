import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { createFileComparison, storedNames, type FileComparison } from "./comparefiles.ts";
import { nextTurn, sha256, sha256InSlices } from "./encoding.ts";
import type { IndexEntry } from "./entries.ts";
import { unusableHtml } from "./helpers.ts";
import type { ExportCount, IndexCollection } from "./indexes.ts";
import {
  createOwnedFiles,
  filesDigest,
  isCertain,
  leftAsTheyAre,
  recordedDigest,
  stoppedFailure,
  WRITE_ROUNDS,
  type OwnedFilePut,
  type OwnedFileRecord,
  type OwnedFileRecords,
  type OwnedFilesConfig,
  type OwnedFilesDeps,
  type OwnedFileVersion,
} from "./ownedfiles.ts";
import {
  cutAtWord,
  SEARCH_CONTENT_TYPE,
  SEARCH_DIRECTORY,
  searchContentOf,
  searchEntryOf,
  searchFileName,
  searchLinePieces,
  searchPageOf,
  type SearchContent,
  type SearchPage,
  type SearchText,
} from "./search.ts";
import type { SearchCollection } from "./search-format.ts";
import type { SearchCollectionPlan } from "./searchplan.ts";
import { createSearchSources } from "./searchsources.ts";

const SEARCH_CACHE_CHARS = 16 * 1024 * 1024;
const OWNER_CHARS = 8;

export interface SearchFilesConfig {
  enabled: boolean;
  /** Cuts the text of a page at a word end; `null` keeps all of it. */
  maxTextChars: number | null;
  /** A written file above this size in bytes, uncompressed, logs a warning. */
  warnBytes: number;
  collections?: readonly SearchCollectionPlan[];
  unlistedPaths?: readonly string[];
  prefix: string;
  /** Writes a gzip copy `<name>.gz` next to every file. */
  precompress: boolean;
  /** How long a write that another process has begun counts as one that may still store its bytes. */
  claimTtlMs: number;
}

/** The `owners` of a version hold per entry, in file order, eight hex digits that name its page and url. */
export type SearchFileRecord = OwnedFileRecord;

export interface SearchFilesDeps {
  blobs: Blobstore;
  logger: Logger;
  now(): number;
  /** Runs before the first gzip copy is written; a failure keeps the copy from being written. */
  copiesReady?: (() => Promise<Result<void, KestrelError>>) | undefined;
  /** The delivered locales, `[""]` on a site without locales. */
  locales: readonly string[];
  defaultLocale?: string | undefined;
  /** Every page the index files list, read afresh, and how many outputs serve a file. */
  collect(): Promise<Result<IndexCollection, KestrelError>>;
  /** Whether published documents wait for their first render and no export has written the files before; asked while no output serves a file. */
  waitsForRender(): Promise<Result<boolean, KestrelError>>;
  records: OwnedFileRecords;
  stopping(): boolean;
  /** Runs work that came due meanwhile; called before each page an export reads, never while a file is being written. */
  interleave(): Promise<void>;
  /** Called when a prune dropped a page that is still online, because it could not tell whose text the file held. */
  onBehind(): Promise<void>;
}

interface PageText extends SearchText, Pick<SearchPage, "anchored"> {
  revision: string | undefined;
  key: string | undefined;
  size: number;
  hash: string;
  excluded: boolean;
}

/** The extracted text of pages by status row, bounded in characters; a page beyond the bound is not kept. */
export class SearchTextCache {
  readonly #pages = new Map<string, PageText>();
  readonly #limit: number;
  #chars = 0;

  constructor(limit: number = SEARCH_CACHE_CHARS) {
    this.#limit = limit;
  }

  get chars(): number {
    return this.#chars;
  }

  get(rowId: string): PageText | undefined {
    return this.#pages.get(rowId);
  }

  set(rowId: string, page: PageText): void {
    this.forget(rowId);
    const chars = charsOf(page);
    if (this.#chars + chars > this.#limit) return;
    this.#pages.set(rowId, page);
    this.#chars += chars;
  }

  forget(rowId: string): void {
    const page = this.#pages.get(rowId);
    if (page === undefined) return;
    this.#pages.delete(rowId);
    this.#chars -= charsOf(page);
  }

  /** Drops every page whose status row is not among `rowIds`. */
  keepOnly(rowIds: ReadonlySet<string>): void {
    for (const rowId of [...this.#pages.keys()]) if (!rowIds.has(rowId)) this.forget(rowId);
  }
}

function charsOf({ text, headings, anchored }: PageText): number {
  return [headings, ...anchored.values()].flat().reduce((sum, part) => sum + part.length, text.length);
}

function copied(text: string): string {
  return Buffer.from(text).toString();
}

function ownerOf(entry: IndexEntry): string {
  return sha256([entry.path, entry.type, entry.docId, ...(entry.sharedWith ?? [])].join("\u0000")).slice(
    0,
    OWNER_CHARS,
  );
}

function ownerAt(owners: string, index: number): string {
  return owners.slice(index * OWNER_CHARS, (index + 1) * OWNER_CHARS);
}

function ownersIn(owners: string): string[] {
  return Array.from({ length: Math.ceil(owners.length / OWNER_CHARS) }, (_, index) => ownerAt(owners, index));
}

function rowIdsOf(entries: readonly IndexEntry[]): Set<string> {
  return new Set(entries.map((entry) => entry.rowId));
}

function ownersOf(entries: readonly IndexEntry[], locale: string): Map<string, string> {
  return new Map(entries.filter((entry) => entry.locale === locale).map((entry) => [entry.path, ownerOf(entry)]));
}

function isTitledAs(line: string, { path, title, description }: IndexEntry): boolean {
  const shown: unknown = JSON.parse(line);
  const own = searchEntryOf({ url: path, title, description }, { headings: [], text: "" });
  return isRecord(shown) && shown.title === own.title && shown.description === own.description;
}

/** Whether the HTML file of an entry holds the output of a page that is not listed at its URL, as after another page left the path. */
export function holdsForeignPage(entry: IndexEntry, hash: string): boolean {
  if (entry.htmlHashes?.includes(hash) === true || entry.sharedHashes?.includes(hash) === true) return false;
  const writer = entry.writtenFor?.();
  if (writer === undefined) return entry.htmlHashes !== undefined;
  return writer === null || (writer !== entry.rowId && !(entry.sharedWith ?? []).includes(writer));
}

type Listing = Omit<IndexCollection, "candidates" | "seen">;

interface StoredFile {
  version: OwnedFileVersion | undefined;
  content: SearchContent | null;
}

function anchoredOn(path: string, collections: readonly SearchCollection[]): Pick<SearchPage, "anchored"> {
  return {
    anchored: new Map(
      collections.flatMap(({ source }) =>
        source?.page === path && source.anchor !== undefined ? [[source.anchor, source.anchored ?? []] as const] : [],
      ),
    ),
  };
}

function isLineOf(
  entry: IndexEntry,
  { line, index }: { line: string; index: number },
  version: OwnedFileVersion | undefined,
): "recorded" | "titled" | null {
  const recorded = version === undefined ? "" : ownerAt(version.owners, index);
  if (recorded === ownerOf(entry)) return "recorded";
  return recorded === "" && isTitledAs(line, entry) ? "titled" : null;
}

export interface SearchFiles {
  /** Writes the search index file of every delivered locale from the stored HTML. With `alone` it does not let other due work run between two pages. */
  exportAll(alone?: boolean): Promise<Result<ExportCount, KestrelError>>;
  /** Takes every page that is not among the entries of `collected` out of the stored files and the kept texts, removes the files `removeLeftovers` does. */
  prune(collected: Listing): Promise<Result<void, KestrelError>>;
  /** Removes the recorded files that belong to no delivered locale, and all of them without `enabled`, each only while it holds what an export wrote. */
  removeLeftovers(): Promise<Result<void, KestrelError>>;
  /** Compares the stored files with their records, see {@link createFileComparison}. */
  compare(): Promise<Result<FileComparison, KestrelError>>;
  /** {@link recordedDigest} of the files of the delivered locales. */
  digest(): Promise<Result<string | null, KestrelError>>;
}

export function createSearchFiles(
  config: SearchFilesConfig,
  deps: SearchFilesDeps,
  cache: SearchTextCache = new SearchTextCache(),
): SearchFiles {
  const { blobs, logger } = deps;
  const names = new Set(deps.locales.map(searchFileName));
  const owned: OwnedFilesConfig = {
    directory: `${config.prefix}${SEARCH_DIRECTORY}`,
    contentType: SEARCH_CONTENT_TYPE,
    precompress: config.precompress,
    claimTtlMs: config.claimTtlMs,
  };
  const ownedDeps: OwnedFilesDeps = {
    blobs,
    logger,
    records: deps.records,
    now: () => deps.now(),
    copiesReady: deps.copiesReady,
    stopping: () => deps.stopping(),
  };
  const files = createOwnedFiles(owned, ownedDeps);
  const sources = createSearchSources(config.collections ?? [], {
    logger,
    defaultLocale: deps.defaultLocale,
    unlistedPaths: config.unlistedPaths ?? [],
  });

  type Content = { collections: SearchCollection[]; lines: string[]; owners: string };
  const put = (
    name: string,
    locale: string,
    { collections, lines, owners }: Content,
    basis: OwnedFileRecord,
  ): Promise<Result<OwnedFilePut, KestrelError>> =>
    files.put(name, searchLinePieces(locale, lines, collections), owners, basis);

  const matches = (page: PageText | undefined, entry: IndexEntry, anchors: readonly string[]): page is PageText =>
    page !== undefined &&
    anchors.every((anchor) => page.anchored.has(anchor)) &&
    entry.revision !== undefined &&
    entry.htmlKey !== undefined &&
    page.revision === entry.revision &&
    page.key === entry.htmlKey &&
    !holdsForeignPage(entry, page.hash);

  const listSizes = (): (() => Promise<ReadonlyMap<string, number>>) => {
    let sizes: Promise<ReadonlyMap<string, number>> | undefined;
    return () =>
      (sizes ??= blobs
        .list(config.prefix)
        .then((listed) => (isErr(listed) ? new Map() : new Map(listed.value.map((file) => [file.key, file.size])))));
  };

  type PageReader = (
    entry: IndexEntry,
    anchors: readonly string[],
  ) => Promise<Result<PageText | "missing" | "foreign", KestrelError>>;

  const pageReader = (): PageReader => {
    const read = new Map<string, PageText>();
    const sizes = listSizes();
    return async (entry, anchors) => {
      const own = read.get(entry.rowId);
      if (matches(own, entry, anchors)) return ok(own);
      const cached = cache.get(entry.rowId);
      if (
        matches(cached, entry, anchors) &&
        entry.htmlKey !== undefined &&
        (await sizes()).get(entry.htmlKey) === cached.size
      ) {
        read.set(entry.rowId, cached);
        return ok(cached);
      }
      const stored = await entry.html();
      if (isErr(stored)) return stored;
      if (stored.value === null) return ok("missing");
      if (holdsForeignPage(entry, stored.value.hash)) return ok("foreign");
      const { text: html, hash } = stored.value;
      const { content: found, anchored } = searchPageOf(html, anchors);
      if (found === null)
        logger.info(
          "delivery/static: the delivered page has a robots meta with noindex, the search index leaves it out",
          { type: entry.type, id: entry.docId, locale: entry.locale, path: entry.path },
        );
      const page: PageText = {
        headings: (found?.headings ?? []).map(copied),
        text: copied(cutAtWord(found?.text ?? "", config.maxTextChars)),
        excluded: found === null,
        anchored: new Map([...anchored].map(([anchor, ids]) => [anchor, ids.map(copied)])),
        revision: entry.revision,
        key: entry.htmlKey,
        size: Buffer.byteLength(html),
        hash,
      };
      read.set(entry.rowId, page);
      await nextTurn();
      return ok(page);
    };
  };

  const readStored = async (
    name: string,
    locale: string,
    record: OwnedFileRecord,
  ): Promise<Result<StoredFile | null, KestrelError>> => {
    const stored = await blobs.get(files.keyOf(name));
    if (isErr(stored) && stored.error.code !== "NOT_FOUND") return stored;
    const body = isErr(stored) ? null : stored.value;
    if (body === null) return ok(null);
    const hash = await sha256InSlices(body);
    return ok({
      version: record.find((candidate) => candidate.hash === hash),
      content: searchContentOf(new TextDecoder().decode(body), locale),
    });
  };

  const writeLocale = async (
    locale: string,
    readPage: PageReader,
    round = 1,
  ): Promise<Result<{ entries: number; hash: string }, KestrelError>> => {
    await nextTurn();
    if (deps.stopping()) return err(stoppedFailure());
    const name = searchFileName(locale);
    const basis = await files.record(name);
    if (isErr(basis)) return basis;
    const collected = await deps.collect();
    if (isErr(collected)) return collected;
    cache.keepOnly(rowIdsOf(collected.value.entries));
    const before = collected.value.waiting === 0 ? ok(null) : await readStored(name, locale, basis.value);
    if (isErr(before)) return before;
    const keptLines = new Map(
      (before.value?.content?.lines ?? []).map(({ url, line }, index) => [url, { line, index }]),
    );
    const lines: string[] = [];
    let owners = "";
    const listed = new Map<string, Pick<SearchPage, "anchored">>();
    const left = new Map<string, "page-noindex" | "page-not-rendered">();
    const anchors = sources.anchors(collected.value);
    for (const entry of collected.value.entries) {
      if (entry.locale !== locale) continue;
      if (deps.stopping()) return err(stoppedFailure());
      if (entry.waits === true) {
        const kept = keptLines.get(entry.path);
        if (kept === undefined || isLineOf(entry, kept, before.value?.version) === null) {
          left.set(entry.path, "page-not-rendered");
          continue;
        }
        listed.set(entry.path, anchoredOn(entry.path, before.value?.content?.collections ?? []));
        lines.push(kept.line);
        owners += ownerOf(entry);
        continue;
      }
      const page = await readPage(entry, anchors.get(entry.rowId) ?? []);
      if (isErr(page)) return page;
      const effect = "the search index leaves the page out";
      if (page.value === "missing") {
        logger.error(...unusableHtml(entry, "missing", effect));
        left.set(entry.path, "page-not-rendered");
        continue;
      }
      if (page.value === "foreign") {
        logWarn(logger, ...unusableHtml(entry, "foreign", effect));
        left.set(entry.path, "page-not-rendered");
        continue;
      }
      cache.set(entry.rowId, page.value);
      if (page.value.excluded) {
        left.set(entry.path, "page-noindex");
        continue;
      }
      listed.set(entry.path, page.value);
      lines.push(
        JSON.stringify(
          searchEntryOf(
            {
              url: entry.path,
              title: entry.title,
              description: entry.description,
              collection: sources.names.has(entry.type) ? entry.type : undefined,
            },
            page.value,
          ),
        ),
      );
      owners += ownerOf(entry);
    }
    const written = await put(
      name,
      locale,
      { collections: sources.collections(locale, collected.value, { listed, left }), lines, owners },
      basis.value,
    );
    if (isErr(written)) return written;
    const { stored, bytes, hash, again } = written.value;
    if (again && round < WRITE_ROUNDS) return writeLocale(locale, readPage, round + 1);
    if (stored && bytes > config.warnBytes) {
      logWarn(
        logger,
        `delivery/static: the search index file ${SEARCH_DIRECTORY}${name} has ${bytes} bytes, more than search.warnBytes (${config.warnBytes}); search.maxTextChars bounds the text per page`,
        { file: `${SEARCH_DIRECTORY}${name}`, bytes, entries: lines.length },
      );
    }
    return ok({ entries: lines.length, hash });
  };

  const exportAll: SearchFiles["exportAll"] = async (alone = false) => {
    if (deps.stopping()) return err(stoppedFailure());
    if (!config.enabled) return ok({ entries: 0 });
    const collected = await deps.collect();
    if (isErr(collected)) return collected;
    const seen = collected.value.seen.html;
    const waits = collected.value.candidates === 0 ? await deps.waitsForRender() : ok(false);
    if (isErr(waits)) return waits;
    if (waits.value) {
      const recorded = await deps.records.all();
      return isErr(recorded)
        ? recorded
        : ok({
            entries: 0,
            skipped: true,
            seen,
            ...leftAsTheyAre([...recorded.value].filter(([name]) => isWritten(name))),
          });
    }
    const readPage = pageReader();
    const anchors = sources.anchors(collected.value);
    for (const entry of collected.value.entries) {
      if (entry.waits === true) continue;
      if (!alone) await deps.interleave();
      if (deps.stopping()) return err(stoppedFailure());
      const page = await readPage(entry, anchors.get(entry.rowId) ?? []);
      if (isErr(page)) return page;
    }
    let entries = 0;
    const hashes = new Map<string, string>();
    for (const locale of deps.locales) {
      const written = await files.locked(() => writeLocale(locale, readPage));
      if (isErr(written)) return written;
      entries += written.value.entries;
      hashes.set(searchFileName(locale), written.value.hash);
    }
    return ok({ entries, seen, files: filesDigest(hashes) });
  };

  const pruneLocale = async (
    locale: string,
    listing: Listing,
    relist: () => Promise<Result<Listing, KestrelError>>,
  ): Promise<Result<{ behind: boolean; again?: boolean }, KestrelError>> => {
    const name = searchFileName(locale);
    const record = await files.record(name);
    if (isErr(record)) return record;
    const known = files.held(name, record.value);
    if (known !== undefined) {
      const current = new Set(ownersOf(listing.entries, locale).values());
      const owners = ownersIn(known.owners);
      if (owners.every((owner) => current.has(owner))) return ok({ behind: false });
    }
    files.release(name);
    const stored = await readStored(name, locale, record.value);
    if (isErr(stored)) return stored;
    if (stored.value === null) {
      const discarded = await files.discard(name, record.value);
      if (isErr(discarded)) return discarded;
      if (!discarded.value) files.hold(name, { hash: "", owners: "" }, []);
      return ok({ behind: false, again: discarded.value });
    }
    const { version, content } = stored.value;
    const lines = content?.lines ?? null;
    const isAttributed = version !== undefined && version.owners.length === (lines ?? []).length * OWNER_CHARS;
    if (lines === null && listing.waiting > 0 && version?.owners === "") return ok({ behind: false });
    if (lines === null && version === undefined) {
      const copyGone = await files.removeOwnCopy(name, record.value);
      return isErr(copyGone) ? copyGone : ok({ behind: false });
    }
    const kept = ({ entries, waiting }: Listing): Content & { urls: Set<string>; behind: boolean } => {
      const current = new Map(entries.filter((entry) => entry.locale === locale).map((entry) => [entry.path, entry]));
      const result = {
        collections: isAttributed || waiting > 0 ? (content?.collections ?? []) : [],
        lines: [] as string[],
        owners: "",
        urls: new Set<string>(),
        behind: lines === null,
      };
      for (const [index, { url, line }] of (lines ?? []).entries()) {
        const entry = current.get(url);
        if (entry === undefined) continue;
        const own = isLineOf(entry, { line, index }, version);
        if (own !== "recorded") result.behind ||= entry.waits !== true;
        if (own === null || (own === "titled" && waiting === 0)) continue;
        result.lines.push(line);
        result.urls.add(url);
        result.owners += ownerOf(entry);
      }
      return result;
    };
    let left = kept(listing);
    if (version !== undefined && lines !== null && left.lines.length === lines.length) {
      const copied = await files.hasCopy(name);
      if (isErr(copied)) return copied;
      if (!isCertain(record.value) || !copied.value) {
        const settled = await put(name, locale, left, record.value);
        return isErr(settled) ? settled : ok({ behind: left.behind, again: settled.value.again });
      }
      if (version.owners === left.owners) {
        files.hold(name, version, record.value);
        return ok({ behind: false });
      }
      const attributed = await put(name, locale, left, record.value);
      return isErr(attributed) ? attributed : ok({ behind: left.behind, again: attributed.value.again });
    }
    const fresh = await relist();
    if (isErr(fresh)) return fresh;
    left = kept(fresh.value);
    const written = await put(
      name,
      locale,
      { ...left, collections: sources.without(left.collections, locale, left.urls, fresh.value) },
      record.value,
    );
    return isErr(written) ? written : ok({ behind: left.behind, again: written.value.again });
  };

  const isWritten = (name: string): boolean => config.enabled && names.has(name);

  const prune: SearchFiles["prune"] = async (collected) => {
    const pruned = await files.locked(async (): Promise<Result<{ behind: boolean }, KestrelError>> => {
      cache.keepOnly(rowIdsOf(collected.entries));
      const leftovers = await files.removeOthers(isWritten);
      if (isErr(leftovers)) return leftovers;
      if (!config.enabled) return ok({ behind: false });
      let fresh: Listing | undefined;
      const relist = async (): Promise<Result<Listing, KestrelError>> => {
        if (fresh === undefined) {
          const again = await deps.collect();
          if (isErr(again)) return again;
          fresh = again.value;
        }
        return ok(fresh);
      };
      let behind = false;
      for (const locale of deps.locales) {
        let result = await pruneLocale(locale, collected, relist);
        for (let round = 1; !isErr(result) && result.value.again === true && round < WRITE_ROUNDS; round++) {
          fresh = undefined;
          result = await pruneLocale(locale, collected, relist);
        }
        if (isErr(result)) return result;
        behind ||= result.value.behind || result.value.again === true;
        await nextTurn();
      }
      return ok({ behind });
    });
    if (isErr(pruned)) return pruned;
    if (pruned.value.behind) await deps.onBehind();
    return ok();
  };

  const digest: SearchFiles["digest"] = async () => {
    const recorded = await deps.records.all();
    return isErr(recorded) ? recorded : ok(recordedDigest([...recorded.value].filter(([name]) => isWritten(name))));
  };

  const compare = createFileComparison(owned, ownedDeps, {
    isWritten,
    isOwn: (name, body) => searchContentOf(new TextDecoder().decode(body), name.replace(/\.json$/, "")) !== null,
    names: async () => {
      const stored = await storedNames(blobs, owned.directory);
      return isErr(stored)
        ? stored
        : ok([...stored.value].filter((name) => names.has(name) || name === searchFileName("")));
    },
    writtenAtStart: false,
  });

  return {
    exportAll,
    prune,
    compare,
    removeLeftovers: () => files.locked(() => files.removeOthers(isWritten)),
    digest,
  };
}
