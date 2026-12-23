import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { copyKeyOf, gzipBytes } from "./compress.ts";
import { encodePieces, hashOfStored, joined, nextTurn, sha256, sha256InSlices } from "./encoding.ts";
import type { ExportCount, IndexEntry } from "./indexes.ts";
import { cutAtWord, SEARCH_CONTENT_TYPE, SEARCH_DIRECTORY, searchEntryOf, searchFileName, searchLinePieces, searchLinesOf, searchTextOf, type SearchText } from "./search.ts";

const SEARCH_CACHE_CHARS = 16 * 1024 * 1024;
const OWNER_CHARS = 8;
const KEPT_VERSIONS = 4;

export interface SearchFilesConfig {
  enabled: boolean;
  /** Cuts the text of a page at a word end; `null` keeps all of it. */
  maxTextChars: number | null;
  /** A written file above this size in bytes, uncompressed, logs a warning. */
  warnBytes: number;
  prefix: string;
  /** Writes a gzip copy `<name>.gz` next to every file. */
  precompress: boolean;
}

/** A content a search index file has, or may have after a write that was cut off: its sha256 (hex), and per entry, in file order, eight hex digits that name its page and url. */
export interface SearchFileVersion {
  hash: string;
  owners: string;
}

/** What this module may have stored in one search index file, the newest first; more than one while a write is under way or was cut off. */
export type SearchFileRecord = readonly SearchFileVersion[];

export interface SearchFilesDeps {
  blobs: Blobstore;
  logger: Logger;
  /** Runs before the first gzip copy is written; a failure keeps the copy from being written. */
  copiesReady?: (() => Promise<Result<void, KestrelError>>) | undefined;
  /** The delivered locales, `[""]` on a site without locales. */
  locales: readonly string[];
  /** Every page the index files list, read afresh, and how many outputs serve a file. */
  collect(): Promise<Result<{ candidates: number; entries: IndexEntry[] }, KestrelError>>;
  publishedExists(): Promise<Result<boolean, KestrelError>>;
  /** What this module stored per file name, kept across restarts. */
  records: {
    names(): Promise<Result<string[], KestrelError>>;
    read(name: string): Promise<Result<SearchFileRecord, KestrelError>>;
    write(name: string, record: SearchFileRecord): Promise<Result<void, KestrelError>>;
  };
  stopping(): boolean;
  /** Runs work that came due meanwhile; called before each page an export reads, never while a file is being written. */
  interleave(): Promise<void>;
  /** Called when a prune dropped a page that is still online, because it could not tell whose text the file held. */
  onBehind(): Promise<void>;
}

interface PageText extends SearchText {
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

function charsOf(page: SearchText): number {
  return page.headings.reduce((sum, heading) => sum + heading.length, page.text.length);
}

function copied(text: string): string {
  return Buffer.from(text).toString();
}

function ownerOf(entry: IndexEntry): string {
  return sha256([entry.path, entry.type, entry.docId, ...(entry.sharedWith ?? [])].join("\u0000")).slice(0, OWNER_CHARS);
}

function ownerAt(owners: string, index: number): string {
  return owners.slice(index * OWNER_CHARS, (index + 1) * OWNER_CHARS);
}

function rowIdsOf(entries: readonly IndexEntry[]): Set<string> {
  return new Set(entries.map((entry) => entry.rowId));
}

function ownersOf(entries: readonly IndexEntry[], locale: string): Map<string, string> {
  return new Map(entries.filter((entry) => entry.locale === locale).map((entry) => [entry.path, ownerOf(entry)]));
}

/** Whether the HTML file of an entry holds the output of a page that is not listed at its URL, as after another page left the path. */
export function holdsForeignPage(entry: IndexEntry, hash: string): boolean {
  if (entry.htmlHashes?.includes(hash) === true || entry.sharedHashes?.includes(hash) === true) return false;
  const writer = entry.writtenFor?.();
  if (writer === undefined) return entry.htmlHashes !== undefined;
  return writer === null || (writer !== entry.rowId && !(entry.sharedWith ?? []).includes(writer));
}

export interface SearchFiles {
  /** Writes the search index file of every delivered locale from the stored HTML. With `alone` it does not let other due work run between two pages. */
  exportAll(alone?: boolean): Promise<Result<ExportCount, KestrelError>>;
  /** Takes every page that `listed` does not have out of the stored files and the kept texts, and removes the file of a locale that is not delivered. */
  prune(listed: readonly IndexEntry[]): Promise<Result<void, KestrelError>>;
  /** Removes the files this module wrote, each only while it holds what was written last. */
  removeAll(): Promise<Result<void, KestrelError>>;
}

export function createSearchFiles(config: SearchFilesConfig, deps: SearchFilesDeps, cache: SearchTextCache = new SearchTextCache()): SearchFiles {
  const { blobs, logger, records } = deps;
  const held = new Map<string, { hash: string; owners: ReadonlySet<string> }>();
  const names = new Set(deps.locales.map(searchFileName));
  const keyOf = (name: string): string => `${config.prefix}${SEARCH_DIRECTORY}${name}`;
  let leftoversGone = false;
  let queue: Promise<void> = Promise.resolve();

  const stopped = (): KestrelError => failure("TRANSIENT", "delivery/static: the process is stopping, the export runs again after the restart");

  const locked = <T>(run: () => Promise<T>): Promise<T> => {
    const result = queue.then(run);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const storedHashes = async (key: string): Promise<Result<Array<string | null>, KestrelError>> => {
    const file = await hashOfStored(blobs, key, false);
    if (isErr(file)) return file;
    const copy = await hashOfStored(blobs, copyKeyOf(key), true);
    return isErr(copy) ? copy : ok([file.value, copy.value]);
  };

  const removeIfOwn = async (key: string, unpack: boolean, record: SearchFileRecord): Promise<Result<void, KestrelError>> => {
    const hash = await hashOfStored(blobs, key, unpack);
    if (isErr(hash)) return hash;
    return record.some((version) => version.hash === hash.value) ? blobs.remove(key) : ok();
  };

  const put = async (name: string, locale: string, lines: readonly string[], owners: string): Promise<Result<{ stored: boolean; bytes: number }, KestrelError>> => {
    const encoded = await encodePieces(searchLinePieces(locale, lines), () => deps.stopping());
    if (encoded === null) return err(stopped());
    const { hash } = encoded;
    const bytes = encoded.parts.reduce((sum, part) => sum + part.byteLength, 0);
    const recorded = await records.read(name);
    if (isErr(recorded)) return recorded;
    const [last, ...older] = recorded.value;
    const known = held.get(name);
    held.delete(name);
    const version: SearchFileVersion = { hash, owners };
    const settle = async (): Promise<Result<void, KestrelError>> => {
      const settled = await records.write(name, [version]);
      if (!isErr(settled)) held.set(name, { hash, owners: new Set(lines.map((_, index) => ownerAt(owners, index))) });
      return settled;
    };
    if (known?.hash === hash && last?.hash === hash && older.length === 0) {
      if (last.owners !== owners) {
        const settled = await settle();
        return isErr(settled) ? settled : ok({ stored: false, bytes });
      }
      held.set(name, known);
      return ok({ stored: false, bytes });
    }
    const body = await joined(encoded.parts);
    const packed = config.precompress ? await gzipBytes(body) : null;
    if (packed !== null) {
      const ready = await deps.copiesReady?.();
      if (ready !== undefined && isErr(ready)) return ready;
    }
    const key = keyOf(name);
    let others: SearchFileRecord = recorded.value.filter((other) => other.hash !== hash);
    if (others.length >= KEPT_VERSIONS) {
      const current = await storedHashes(key);
      if (isErr(current)) return current;
      others = others.filter((other) => current.value.includes(other.hash));
    }
    const noted = await records.write(name, [version, ...others]);
    if (isErr(noted)) return noted;
    const copyGone = await blobs.remove(copyKeyOf(key));
    if (isErr(copyGone)) return copyGone;
    const stored = await blobs.put(key, body, { contentType: SEARCH_CONTENT_TYPE });
    if (isErr(stored)) return stored;
    if (packed !== null) {
      const copied = await blobs.put(copyKeyOf(key), packed, { contentType: "application/gzip" });
      if (isErr(copied)) {
        await blobs.remove(copyKeyOf(key));
        return copied;
      }
    }
    const settled = await settle();
    return isErr(settled) ? settled : ok({ stored: true, bytes });
  };

  const matches = (page: PageText | undefined, entry: IndexEntry): page is PageText => page !== undefined && entry.revision !== undefined && entry.htmlKey !== undefined && page.revision === entry.revision && page.key === entry.htmlKey && !holdsForeignPage(entry, page.hash);

  const listSizes = (): (() => Promise<ReadonlyMap<string, number>>) => {
    let sizes: Promise<ReadonlyMap<string, number>> | undefined;
    return () => (sizes ??= blobs.list(config.prefix).then((listed) => (isErr(listed) ? new Map() : new Map(listed.value.map((file) => [file.key, file.size])))));
  };

  type PageReader = (entry: IndexEntry) => Promise<Result<PageText | "missing" | "foreign", KestrelError>>;

  const pageReader = (): PageReader => {
    const read = new Map<string, PageText>();
    const sizes = listSizes();
    return async (entry) => {
      const own = read.get(entry.rowId);
      if (matches(own, entry)) return ok(own);
      const cached = cache.get(entry.rowId);
      if (matches(cached, entry) && entry.htmlKey !== undefined && (await sizes()).get(entry.htmlKey) === cached.size) {
        read.set(entry.rowId, cached);
        return ok(cached);
      }
      const stored = await entry.html();
      if (isErr(stored)) return stored;
      if (stored.value === null) return ok("missing");
      if (holdsForeignPage(entry, stored.value.hash)) return ok("foreign");
      const { text: html, hash } = stored.value;
      const found = searchTextOf(html);
      if (found === null) logger.info("delivery/static: the delivered page has a robots meta with noindex, the search index leaves it out", { type: entry.type, id: entry.docId, locale: entry.locale, path: entry.path });
      const page: PageText = { headings: (found?.headings ?? []).map(copied), text: copied(cutAtWord(found?.text ?? "", config.maxTextChars)), excluded: found === null, revision: entry.revision, key: entry.htmlKey, size: Buffer.byteLength(html), hash };
      read.set(entry.rowId, page);
      await nextTurn();
      return ok(page);
    };
  };

  const writeLocale = async (locale: string, readPage: PageReader): Promise<Result<number, KestrelError>> => {
    if (deps.stopping()) return err(stopped());
    const collected = await deps.collect();
    if (isErr(collected)) return collected;
    cache.keepOnly(rowIdsOf(collected.value.entries));
    const lines: string[] = [];
    let owners = "";
    for (const entry of collected.value.entries) {
      if (entry.locale !== locale) continue;
      if (deps.stopping()) return err(stopped());
      const page = await readPage(entry);
      if (isErr(page)) return page;
      const where = { type: entry.type, id: entry.docId, locale, path: entry.path };
      if (page.value === "missing") {
        logger.error("delivery/static: rendered output missing for the search index, the page is left out", where);
        continue;
      }
      if (page.value === "foreign") {
        logWarn(logger, "delivery/static: the stored file is not what the last render of the page stored, the search index leaves the page out", where);
        continue;
      }
      cache.set(entry.rowId, page.value);
      if (page.value.excluded) continue;
      lines.push(JSON.stringify(searchEntryOf({ url: entry.path, title: entry.title, description: entry.description }, page.value)));
      owners += ownerOf(entry);
    }
    const name = searchFileName(locale);
    const written = await put(name, locale, lines, owners);
    if (isErr(written)) return written;
    const { stored, bytes } = written.value;
    if (stored && bytes > config.warnBytes) {
      logWarn(logger, `delivery/static: the search index file ${SEARCH_DIRECTORY}${name} has ${bytes} bytes, more than search.warnBytes (${config.warnBytes}); search.maxTextChars bounds the text per page`, { file: `${SEARCH_DIRECTORY}${name}`, bytes, entries: lines.length });
    }
    return ok(lines.length);
  };

  const exportAll: SearchFiles["exportAll"] = async (alone = false) => {
    if (deps.stopping()) return err(stopped());
    if (!config.enabled) return ok({ entries: 0 });
    const collected = await deps.collect();
    if (isErr(collected)) return collected;
    if (collected.value.candidates === 0) {
      const published = await deps.publishedExists();
      if (isErr(published)) return published;
      if (published.value) return ok({ entries: 0, skipped: true });
    }
    const readPage = pageReader();
    for (const entry of collected.value.entries) {
      if (!alone) await deps.interleave();
      if (deps.stopping()) return err(stopped());
      const page = await readPage(entry);
      if (isErr(page)) return page;
    }
    let entries = 0;
    for (const locale of deps.locales) {
      const written = await locked(() => writeLocale(locale, readPage));
      if (isErr(written)) return written;
      entries += written.value;
    }
    return ok({ entries });
  };

  const removeOwned = async (name: string): Promise<Result<void, KestrelError>> => {
    const record = await records.read(name);
    if (isErr(record)) return record;
    if (record.value.length === 0) return ok();
    held.delete(name);
    const copyGone = await removeIfOwn(copyKeyOf(keyOf(name)), true, record.value);
    if (isErr(copyGone)) return copyGone;
    const fileGone = await removeIfOwn(keyOf(name), false, record.value);
    if (isErr(fileGone)) return fileGone;
    return records.write(name, []);
  };

  const removeLeftovers = async (kept: ReadonlySet<string>): Promise<Result<void, KestrelError>> => {
    if (leftoversGone) return ok();
    const recorded = await records.names();
    if (isErr(recorded)) return recorded;
    for (const name of recorded.value) {
      if (kept.has(name)) continue;
      const removed = await removeOwned(name);
      if (isErr(removed)) return removed;
    }
    leftoversGone = true;
    return ok();
  };

  const hasCopy = async (name: string): Promise<Result<boolean, KestrelError>> => {
    if (!config.precompress) return ok(true);
    const key = copyKeyOf(keyOf(name));
    const listed = await blobs.list(key);
    return isErr(listed) ? listed : ok(listed.value.some((file) => file.key === key));
  };

  const pruneLocale = async (locale: string, listed: readonly IndexEntry[], relist: () => Promise<Result<readonly IndexEntry[], KestrelError>>): Promise<Result<{ behind: boolean }, KestrelError>> => {
    const name = searchFileName(locale);
    const known = held.get(name);
    if (known !== undefined) {
      const current = new Set(ownersOf(listed, locale).values());
      if ([...known.owners].every((owner) => current.has(owner))) return ok({ behind: false });
    }
    held.delete(name);
    const stored = await blobs.get(keyOf(name));
    if (isErr(stored) && stored.error.code !== "NOT_FOUND") return stored;
    const body = isErr(stored) ? null : stored.value;
    if (body === null) {
      const copyGone = await blobs.remove(copyKeyOf(keyOf(name)));
      if (isErr(copyGone)) return copyGone;
      held.set(name, { hash: "", owners: new Set() });
      return ok({ behind: false });
    }
    const record = await records.read(name);
    if (isErr(record)) return record;
    const hash = await sha256InSlices(body);
    const version = record.value.find((candidate) => candidate.hash === hash);
    const lines = searchLinesOf(new TextDecoder().decode(body), locale);
    if (lines === null && version === undefined) {
      const copyGone = await removeIfOwn(copyKeyOf(keyOf(name)), true, record.value);
      return isErr(copyGone) ? copyGone : ok({ behind: false });
    }
    const kept = (entries: readonly IndexEntry[]): { lines: string[]; owners: string; behind: boolean } => {
      const current = ownersOf(entries, locale);
      const result = { lines: [] as string[], owners: "", behind: lines === null };
      for (const [index, { url, line }] of (lines ?? []).entries()) {
        const owner = current.get(url);
        if (owner === undefined) continue;
        if (version === undefined || ownerAt(version.owners, index) !== owner) {
          result.behind = true;
          continue;
        }
        result.lines.push(line);
        result.owners += owner;
      }
      return result;
    };
    let left = kept(listed);
    if (version !== undefined && lines !== null && left.lines.length === lines.length) {
      const copied = await hasCopy(name);
      if (isErr(copied)) return copied;
      if (record.value.length > 1 || !copied.value) {
        const settled = await put(name, locale, left.lines, left.owners);
        return isErr(settled) ? settled : ok({ behind: false });
      }
      held.set(name, { hash, owners: new Set(lines.map((_, index) => ownerAt(version.owners, index))) });
      return ok({ behind: false });
    }
    const fresh = await relist();
    if (isErr(fresh)) return fresh;
    left = kept(fresh.value);
    const written = await put(name, locale, left.lines, left.owners);
    return isErr(written) ? written : ok({ behind: left.behind });
  };

  const prune: SearchFiles["prune"] = async (listed) => {
    const pruned = await locked(async (): Promise<Result<{ behind: boolean }, KestrelError>> => {
      cache.keepOnly(rowIdsOf(listed));
      const leftovers = await removeLeftovers(names);
      if (isErr(leftovers)) return leftovers;
      let fresh: readonly IndexEntry[] | undefined;
      const relist = async (): Promise<Result<readonly IndexEntry[], KestrelError>> => {
        if (fresh === undefined) {
          const collected = await deps.collect();
          if (isErr(collected)) return collected;
          fresh = collected.value.entries;
        }
        return ok(fresh);
      };
      let behind = false;
      for (const locale of deps.locales) {
        const result = await pruneLocale(locale, listed, relist);
        if (isErr(result)) return result;
        behind ||= result.value.behind;
      }
      return ok({ behind });
    });
    if (isErr(pruned)) return pruned;
    if (pruned.value.behind) await deps.onBehind();
    return ok();
  };

  return { exportAll, prune, removeAll: () => locked(() => removeLeftovers(new Set())) };
}
