import { createHash, type Hash } from "node:crypto";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { publishedLocale } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { createFileComparison, type FileComparison } from "./comparefiles.ts";
import { ROBOTS_KEY, SITEMAP_KEY } from "./constants.ts";
import { isNoindex } from "./declared.ts";
import { nextTurn, sha256InSlices } from "./encoding.ts";
import { createLlmsFull } from "./llmsfull.ts";
import {
  createOwnedFiles,
  filesDigest,
  recordedDigest,
  stoppedFailure,
  WRITE_ROUNDS,
  type OwnedFileRecord,
  type OwnedFileRecords,
  type OwnedFilesConfig,
  type OwnedFilesDeps,
} from "./ownedfiles.ts";
import { pageUrl } from "./site-url.ts";
import { createSearchFiles, type SearchFilesConfig, type SearchFilesDeps } from "./searchfiles.ts";
import {
  buildLlmsTxt,
  LLMS_CONTENT_TYPE,
  LLMS_FULL_KEY,
  LLMS_KEY,
  type LlmsConfig,
  type LlmsHeader,
  type LlmsSection,
} from "./llms.ts";
import type { WithoutText } from "./withouttext.ts";
import { SEARCH_CONTENT_TYPE, SEARCH_DIRECTORY } from "./search.ts";
import { dedupeEntries, type IndexCandidate, type IndexEntry } from "./entries.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export { ROBOTS_KEY, SITEMAP_KEY } from "./constants.ts";
export { normalizeSiteUrl, pageUrl } from "./site-url.ts";
export { dedupeEntries, type IndexCandidate, type IndexEntry, type StoredHtml } from "./entries.ts";

export const SITEMAP_CONTENT_TYPE = "application/xml; charset=utf-8";
export const ROBOTS_CONTENT_TYPE = "text/plain; charset=utf-8";

/** The content type each index file is written with, keyed by its name under the prefix. */
export const INDEX_FILE_TYPES = Object.freeze({
  [SITEMAP_KEY]: SITEMAP_CONTENT_TYPE,
  [ROBOTS_KEY]: ROBOTS_CONTENT_TYPE,
  [LLMS_KEY]: LLMS_CONTENT_TYPE,
  [LLMS_FULL_KEY]: LLMS_CONTENT_TYPE,
} as const);

export type IndexFileName = keyof typeof INDEX_FILE_TYPES;

export const INDEX_FILE_NAMES: readonly IndexFileName[] = Object.freeze([
  SITEMAP_KEY,
  ROBOTS_KEY,
  LLMS_KEY,
  LLMS_FULL_KEY,
]);

export function isIndexFileName(name: string): name is IndexFileName {
  return INDEX_FILE_NAMES.some((known) => known === name);
}

/** One index file as an export stored it under the prefix. */
export interface IndexFile {
  name: IndexFileName;
  data: Uint8Array;
  /** The content type the export writes this file with. */
  contentType: string;
  /** The sha256 of `data`, hex. */
  sha256: string;
}

/** One search index file as an export stored it; `name` is `<locale>.json`. */
export type SearchIndexFile = Omit<IndexFile, "name"> & { name: string };

/** Reads `<prefix><name>` as an export stored it; `null` when there is none. Writes nothing and starts no export. */
export async function readIndexFile(
  blobs: Blobstore,
  prefix: string,
  name: IndexFileName,
): Promise<Result<IndexFile | null, KestrelError>> {
  const stored = await readStored(blobs, `${prefix}${name}`);
  if (isErr(stored)) return stored;
  return ok(stored.value === null ? null : { name, contentType: INDEX_FILE_TYPES[name], ...stored.value });
}

/** Reads `<prefix>_search/<name>` as an export stored it; `null` when there is none. */
export async function readSearchFile(
  blobs: Blobstore,
  prefix: string,
  name: string,
): Promise<Result<SearchIndexFile | null, KestrelError>> {
  const stored = await readStored(blobs, `${prefix}${SEARCH_DIRECTORY}${name}`);
  if (isErr(stored)) return stored;
  return ok(stored.value === null ? null : { name, contentType: SEARCH_CONTENT_TYPE, ...stored.value });
}

async function readStored(
  blobs: Blobstore,
  key: string,
): Promise<Result<Pick<IndexFile, "data" | "sha256"> | null, KestrelError>> {
  const read = await blobs.get(key);
  if (isErr(read)) return read.error.code === "NOT_FOUND" ? ok(null) : read;
  return ok(read.value === null ? null : { data: read.value, sha256: await sha256InSlices(read.value) });
}

export type RobotsPolicy = "allow" | "disallow";

export function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&apos;",
  );
}

export interface SitemapAlternate {
  hreflang: string;
  href: string;
}

export interface SitemapUrl {
  loc: string;
  /** Epoch milliseconds; left out of the file when absent. */
  lastmod?: number;
  alternates?: SitemapAlternate[];
}

export function buildSitemapXml(urls: readonly SitemapUrl[]): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
  ];
  for (const url of [...urls].sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0))) {
    lines.push("  <url>", `    <loc>${escapeXml(url.loc)}</loc>`);
    if (url.lastmod !== undefined) lines.push(`    <lastmod>${new Date(url.lastmod).toISOString()}</lastmod>`);
    for (const alt of url.alternates ?? [])
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="${escapeXml(alt.hreflang)}" href="${escapeXml(alt.href)}"/>`,
      );
    lines.push("  </url>");
  }
  lines.push("</urlset>");
  return `${lines.join("\n")}\n`;
}

export function buildRobotsTxt(opts: {
  policy: RobotsPolicy;
  extra: readonly string[];
  sitemapUrl?: string | undefined;
}): string {
  const lines = ["User-agent: *", opts.policy === "allow" ? "Allow: /" : "Disallow: /", ...opts.extra];
  if (opts.sitemapUrl !== undefined) lines.push("", `Sitemap: ${opts.sitemapUrl}`);
  return `${lines.join("\n")}\n`;
}

/** The sitemap URLs of the entries: `lastmod` only for `live` entries, and the locales of one document as alternates of each other plus `x-default` for the default locale, when a document has more than one. */
export function sitemapUrls(entries: readonly IndexEntry[], defaultLocale: string | undefined): SitemapUrl[] {
  const groups = new Map<string, IndexEntry[]>();
  for (const entry of entries) {
    if (entry.locale === "") continue;
    const key = `${entry.type}\u0000${entry.docId}`;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return entries.map((entry) => {
    const group = groups.get(`${entry.type}\u0000${entry.docId}`) ?? [];
    const alternates: SitemapAlternate[] = [];
    if (group.length > 1) {
      for (const member of [...group].sort((a, b) => (a.locale < b.locale ? -1 : 1)))
        alternates.push({ hreflang: member.locale, href: member.url });
      const fallback = group.find((member) => member.locale === defaultLocale);
      if (fallback !== undefined) alternates.push({ hreflang: "x-default", href: fallback.url });
    }
    return {
      loc: entry.url,
      ...(entry.state === "live" ? { lastmod: entry.updatedAt } : {}),
      ...(alternates.length > 0 ? { alternates } : {}),
    };
  });
}

export interface IndexFilesConfig {
  siteUrl: string | undefined;
  sitemap: boolean;
  /** `null` leaves robots.txt alone. */
  robots: { policy: RobotsPolicy; extra: string[] } | null;
  llms: LlmsConfig;
  prefix: string;
  /** Paths whose pages, each with everything below it, are left out of every index file. */
  unlistedPaths: readonly string[];
  /** Writes a gzip copy `<name>.gz` next to every text index file. */
  precompress?: boolean;
  search: Pick<SearchFilesConfig, "enabled" | "maxTextChars" | "warnBytes" | "collections">;
  /** How long a write that another process has begun counts as one that may still store its bytes. */
  claimTtlMs: number;
}

export interface IndexFilesDeps {
  content: Content;
  blobs: Blobstore;
  logger: Logger;
  now(): number;
  /** Runs before the first gzip copy is written; a failure keeps the copy from being written. */
  copiesReady?: () => Promise<Result<void, KestrelError>>;
  /** Whether gzip copies an instance with `precompress` wrote may still be stored. */
  copiesLeft(): Promise<Result<boolean, KestrelError>>;
  fallback: boolean;
  defaultLocale: string | undefined;
  hasLocales: boolean;
  types: string[];
  filterFor(type: string): Filter;
  /** Starts one walk over the pages: what it answers visits every candidate of a type in pages, the ones that wait for their first render included. */
  candidates(): (
    type: string,
    visit: (page: IndexCandidate[]) => Promise<Result<void, KestrelError>>,
  ) => Promise<Result<void, KestrelError>>;
  /** Whether a document of a delivered type is published in a delivered locale whose output is not withheld. */
  publishedExists(): Promise<Result<boolean, KestrelError>>;
  /** Whether an export has ever succeeded without being skipped. */
  hasWritten(writes: "indexes" | "search"): Promise<Result<boolean, KestrelError>>;
  /** What is stored in the files directly under the prefix. */
  records: OwnedFileRecords;
  stopping(): boolean;
  /** Runs work that came due meanwhile; called before each page an llms-full.txt or a search index export reads. */
  interleave(): Promise<void>;
  /** The delivered locales, `[""]` on a site without locales. */
  locales: readonly string[];
  searchRecords: SearchFilesDeps["records"];
  /** Asks for a search index export. */
  onSearchBehind(): Promise<void>;
}

/** Digests of the rendered pages an export read, to tell later whether one has changed. */
export interface SeenPages {
  /** For the files that name pages. */
  list: string;
  /** For the files that read their HTML too. */
  html: string;
  /** For the files that show nothing but their paths, per type. */
  paths: ReadonlyMap<string, string>;
}

/** Every page the index files list, and how many outputs serve a file. */
export interface IndexCollection {
  candidates: number;
  /** How many more pages are online but wait for their first render; their entries have `waits`. */
  waiting: number;
  entries: IndexEntry[];
  /** Every page with a file, also one the index files leave out; absent unless a collection of the search names a page. */
  delivered?: Array<Pick<IndexCandidate, "type" | "docId" | "locale" | "path">>;
  seen: SeenPages;
}

/** How many entries an export wrote; `skipped` when it wrote no list because published documents have no rendered output yet. */
export interface ExportCount {
  entries: number;
  skipped?: true;
  /** Set by an index export that listed pages that wait for their first render. */
  waiting?: true;
  /** The digest of {@link SeenPages} the files depend on. */
  seen?: string;
  /** {@link filesDigest} of the files the export wrote. */
  files?: string;
  /** Of an llms-full.txt export, the pages the file lists without their text. */
  withoutText?: WithoutText;
}

export interface IndexFiles {
  exportIndexes(): Promise<Result<ExportCount, KestrelError>>;
  /** With `alone` it does not let other due work run between two pages. */
  exportLlmsFull(alone?: boolean): Promise<Result<ExportCount, KestrelError>>;
  exportSearchIndex(alone?: boolean): Promise<Result<ExportCount, KestrelError>>;
  /** Removes the recorded files the configuration does not write, except robots.txt, each only while it holds what an export wrote. */
  removeLeftovers(): Promise<Result<void, KestrelError>>;
  /** Compares the stored index files and search index files with their records, see {@link createFileComparison}. */
  compare(): Promise<Array<Result<FileComparison, KestrelError>>>;
  header(): Promise<Result<LlmsHeader, KestrelError>>;
  /** What an export would see now, of all delivered types or of `types`. */
  seen(types?: readonly string[]): Promise<Result<SeenPages, KestrelError>>;
  /** {@link recordedDigest} of the files each export writes. */
  digests(): Promise<Result<Record<"indexes" | "llmsFull" | "search", string | null>, KestrelError>>;
}

const READ_BATCH = 50;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function createIndexFiles(config: IndexFilesConfig, deps: IndexFilesDeps): IndexFiles {
  const { content, blobs, logger } = deps;
  const siteOrigin = config.siteUrl === undefined ? undefined : new URL(config.siteUrl).origin;
  const sitemapOn = config.sitemap && config.siteUrl !== undefined;
  const owned: OwnedFilesConfig = {
    directory: config.prefix,
    contentType: (name) => (isIndexFileName(name) ? INDEX_FILE_TYPES[name] : ROBOTS_CONTENT_TYPE),
    precompress: config.precompress === true,
    claimTtlMs: config.claimTtlMs,
  };
  const ownedDeps: OwnedFilesDeps = {
    blobs,
    logger,
    records: deps.records,
    now: () => deps.now(),
    copiesReady: deps.copiesReady,
    copiesLeft: () => deps.copiesLeft(),
    stopping: () => deps.stopping(),
  };
  const files = createOwnedFiles(owned, ownedDeps);
  const listing = new Set<string>([
    ...(sitemapOn ? [SITEMAP_KEY] : []),
    ...(config.robots === null ? [] : [ROBOTS_KEY]),
    LLMS_KEY,
  ]);

  const header: IndexFiles["header"] = async () => {
    const settings = config.llms.settings;
    let doc: ContentDocument | null = null;
    if (settings.type in content.model().types) {
      const read = await content.get(
        settings.type,
        undefined,
        deps.hasLocales && deps.defaultLocale !== undefined
          ? { locale: deps.defaultLocale, fallback: deps.fallback }
          : {},
      );
      if (isErr(read)) return read;
      doc = read.value;
    }
    const siteName =
      text(doc?.[settings.titleField]) ?? (config.siteUrl === undefined ? "Website" : new URL(config.siteUrl).host);
    const siteDescription = text(doc?.[settings.descriptionField]);
    return ok({ siteName, ...(siteDescription === undefined ? {} : { siteDescription }) });
  };

  const entryOf = (
    candidate: IndexCandidate,
    own: ContentDocument,
    inherited: ContentDocument | undefined,
  ): IndexEntry | null => {
    const field = (name: string): unknown => own[name] ?? inherited?.[name];
    const seo = field(config.llms.seoField);
    const meta = isRecord(seo) ? seo : {};
    if (isNoindex(own, config.llms.seoField) ?? isNoindex(inherited, config.llms.seoField)) return null;
    const description = text(meta.description);
    return {
      ...candidate,
      url: pageUrl(config.siteUrl, candidate.path),
      title: text(meta.title) ?? text(field(config.llms.titleField)) ?? candidate.path,
      ...(description === undefined ? {} : { description }),
      updatedAt: own.updatedAt,
    };
  };

  const fallbackSource = (locale: string): string | undefined =>
    deps.fallback && locale !== "" && deps.defaultLocale !== undefined && locale !== deps.defaultLocale
      ? deps.defaultLocale
      : undefined;

  const publishedRows = async (
    type: string,
    locale: string,
    ids: string[],
  ): Promise<Result<Map<string, ContentDocument>, KestrelError>> => {
    const page = await content.list(
      type,
      { ...deps.filterFor(type), id: { in: ids } },
      { ...(locale === "" ? {} : { locale }), limit: ids.length },
    );
    if (isErr(page)) return page;
    return ok(new Map(page.value.items.map((doc) => [doc.id, doc])));
  };

  const readOneByOne = async (
    type: string,
    page: readonly IndexCandidate[],
    entries: IndexEntry[],
  ): Promise<Result<void, KestrelError>> => {
    for (const candidate of page) {
      if (deps.stopping()) return err(stoppedFailure());
      const read = await publishedLocale(
        content,
        type,
        candidate.docId,
        candidate.locale === "" ? undefined : candidate.locale,
        deps.filterFor(type),
        { fallback: deps.fallback, translations: false },
      );
      if (isErr(read)) return read;
      const entry = read.value === null ? null : entryOf(candidate, read.value, undefined);
      if (entry !== null) entries.push(entry);
      await nextTurn();
    }
    return ok();
  };

  const readInBatches = async (
    type: string,
    page: readonly IndexCandidate[],
    entries: IndexEntry[],
  ): Promise<Result<void, KestrelError>> => {
    const byDoc = new Map<string, IndexCandidate[]>();
    for (const candidate of page) byDoc.set(candidate.docId, [...(byDoc.get(candidate.docId) ?? []), candidate]);
    const docIds = [...byDoc.keys()];
    for (let start = 0; start < docIds.length; start += READ_BATCH) {
      const batch = docIds.slice(start, start + READ_BATCH).flatMap((id) => byDoc.get(id) ?? []);
      const wanted = new Map<string, Set<string>>();
      const want = (locale: string, id: string): void => {
        const ids = wanted.get(locale) ?? new Set<string>();
        ids.add(id);
        wanted.set(locale, ids);
      };
      for (const candidate of batch) {
        want(candidate.locale, candidate.docId);
        const source = fallbackSource(candidate.locale);
        if (source !== undefined) want(source, candidate.docId);
      }
      const rows = new Map<string, Map<string, ContentDocument>>();
      for (const [locale, ids] of wanted) {
        if (deps.stopping()) return err(stoppedFailure());
        const read = await publishedRows(type, locale, [...ids]);
        if (isErr(read)) return read;
        rows.set(locale, read.value);
        await nextTurn();
      }
      for (const candidate of batch) {
        const own = rows.get(candidate.locale)?.get(candidate.docId);
        if (own === undefined) continue;
        const source = fallbackSource(candidate.locale);
        const entry = entryOf(
          candidate,
          own,
          source === undefined ? undefined : rows.get(source)?.get(candidate.docId),
        );
        if (entry !== null) entries.push(entry);
      }
    }
    return ok();
  };

  const unmatched = new Set(config.unlistedPaths);
  let unmatchedLogged = false;
  const logUnmatched = (): void => {
    if (unmatchedLogged || unmatched.size === 0) return;
    unmatchedLogged = true;
    logWarn(
      logger,
      "delivery/static: entries of unlistedPaths match no delivered page, so they leave nothing out of sitemap.xml, the llms files and the search index; check that each is written as the page is delivered, upper and lower case and the locale prefix included",
      { unlistedPaths: [...unmatched] },
    );
  };

  const watchPages = (): { add: (type: string, page: readonly IndexCandidate[]) => void; seen: () => SeenPages } => {
    const list = createHash("sha256");
    const html = createHash("sha256");
    const paths = new Map<string, Hash>();
    return {
      add: (type, page) => {
        const own = paths.get(type) ?? createHash("sha256");
        paths.set(type, own);
        for (const { rowId, state, path, source, version } of page) {
          own.update(JSON.stringify([rowId, path]));
          list.update(JSON.stringify([rowId, state, path, source]));
          html.update(JSON.stringify([rowId, state, path, source, version]));
        }
      },
      seen: () => ({
        list: list.digest("hex"),
        html: html.digest("hex"),
        paths: new Map([...paths].map(([type, hash]) => [type, hash.digest("hex")])),
      }),
    };
  };

  const seen: IndexFiles["seen"] = async (types = deps.types) => {
    const watched = watchPages();
    const visitCandidates = deps.candidates();
    for (const type of types) {
      const visited = await visitCandidates(type, async (page) => {
        if (deps.stopping()) return err(stoppedFailure());
        watched.add(type, page);
        await nextTurn();
        return ok();
      });
      if (isErr(visited)) return visited;
    }
    return ok(watched.seen());
  };

  const namesPages = (config.search.collections ?? []).some(({ source }) => typeof source?.page === "string");

  const collect = async (): Promise<Result<IndexCollection, KestrelError>> => {
    let candidates = 0;
    let waiting = 0;
    const delivered: NonNullable<IndexCollection["delivered"]> = [];
    const watched = watchPages();
    const entries: IndexEntry[] = [];
    const visitCandidates = deps.candidates();
    for (const type of deps.types) {
      const batched = content.model().types[type]?.kind === "multi";
      const visited = await visitCandidates(type, async (page) => {
        if (deps.stopping()) return err(stoppedFailure());
        const waits = page.filter((candidate) => candidate.waits === true).length;
        waiting += waits;
        candidates += page.length - waits;
        watched.add(type, page);
        if (namesPages) for (const { docId, locale, path } of page) delivered.push({ type, docId, locale, path });
        const listed = page.filter((candidate) => {
          const covering = config.unlistedPaths.filter(
            (path) => candidate.path === path || candidate.path.startsWith(`${path}/`),
          );
          for (const path of covering) unmatched.delete(path);
          return covering.length === 0;
        });
        return batched ? readInBatches(type, listed, entries) : readOneByOne(type, listed, entries);
      });
      if (isErr(visited)) return visited;
    }
    return ok({
      candidates,
      waiting,
      entries: dedupeEntries(entries),
      ...(namesPages ? { delivered } : {}),
      seen: watched.seen(),
    });
  };

  const waitsForRender = async (writes: "indexes" | "search"): Promise<Result<boolean, KestrelError>> => {
    const written = await deps.hasWritten(writes);
    if (isErr(written) || written.value) return isErr(written) ? written : ok(false);
    return deps.publishedExists();
  };

  const searchFiles = createSearchFiles(
    {
      ...config.search,
      unlistedPaths: config.unlistedPaths,
      prefix: config.prefix,
      precompress: config.precompress === true,
      claimTtlMs: config.claimTtlMs,
    },
    {
      blobs,
      logger,
      now: () => deps.now(),
      copiesReady: deps.copiesReady,
      locales: deps.locales,
      defaultLocale: deps.defaultLocale,
      collect,
      waitsForRender: () => waitsForRender("search"),
      records: deps.searchRecords,
      stopping: () => deps.stopping(),
      interleave: () => deps.interleave(),
      onBehind: () => deps.onSearchBehind(),
    },
  );

  const sectionsOf = <T>(
    entries: readonly IndexEntry[],
    map: (entry: IndexEntry) => T,
  ): Array<{ heading: string; items: T[] }> =>
    deps.types.map((type) => ({
      heading: config.llms.headings[type] ?? type,
      items: entries.filter((e) => e.type === type).map(map),
    }));

  const kept = (name: string): boolean =>
    listing.has(name) || name === ROBOTS_KEY || (name === LLMS_FULL_KEY && config.llms.full);

  const removeLeftovers: IndexFiles["removeLeftovers"] = async () => {
    const removed = await files.removeOthers(kept);
    const search = await searchFiles.removeLeftovers();
    return isErr(removed) ? removed : search;
  };

  const written = new Set([...listing, ...(config.llms.full ? [LLMS_FULL_KEY] : [])]);
  const compareOwn = createFileComparison(owned, ownedDeps, {
    isWritten: (name) => written.has(name),
    isOwn: () => false,
    names: async () => ok(written),
    writtenAtStart: false,
  });

  const digests: IndexFiles["digests"] = async () => {
    const recorded = await deps.records.all();
    if (isErr(recorded)) return recorded;
    const search = config.search.enabled ? await searchFiles.digest() : ok(null);
    if (isErr(search)) return search;
    const digestOf = (written: (name: string) => boolean): string | null =>
      recordedDigest([...recorded.value].filter(([name]) => written(name)));
    return ok({
      indexes: digestOf((name) => listing.has(name)),
      llmsFull: digestOf((name) => name === LLMS_FULL_KEY),
      search: search.value,
    });
  };

  const writeIndexes = async (
    { candidates, waiting, entries, seen: { list } }: IndexCollection,
    records: ReadonlyMap<string, OwnedFileRecord>,
  ): Promise<Result<ExportCount & { again: boolean }, KestrelError>> => {
    const hashes = new Map<string, string>();
    let again = false;
    const basisOf = (name: string): OwnedFileRecord => records.get(name) ?? [];
    const write = async (name: IndexFileName, content: string): Promise<Result<void, KestrelError>> => {
      await nextTurn();
      const put = await files.put(name, [content], "", basisOf(name));
      if (isErr(put)) return put;
      hashes.set(name, put.value.hash);
      again ||= put.value.again;
      return ok();
    };
    const leftGone = await files.removeOthers(kept);
    if (isErr(leftGone)) return leftGone;
    const discard = async (name: IndexFileName): Promise<Result<void, KestrelError>> => {
      const discarded = await files.discard(name, basisOf(name));
      if (isErr(discarded)) return discarded;
      again ||= discarded.value;
      return ok();
    };
    const unrendered = candidates === 0 && waiting === 0 ? await waitsForRender("indexes") : ok(false);
    if (isErr(unrendered)) return unrendered;
    if (unrendered.value) {
      logWarn(
        logger,
        "delivery/static: published pages exist but none has a rendered output yet, so the export listed no pages",
        {
          code: "no-page-rendered",
          hint: "fix the error the publish status of the pages shows, or run delivery.checkBuild if they were never rendered",
        },
      );
      const discarded = await discard(LLMS_KEY);
      if (isErr(discarded)) return discarded;
    } else {
      const head = await header();
      if (isErr(head)) return head;
      const sections: LlmsSection[] = sectionsOf(entries, (e) => ({
        title: e.title,
        url: e.url,
        ...(e.description === undefined ? {} : { description: e.description }),
      })).map((s) => ({ heading: s.heading, entries: s.items }));
      const llms = await write(LLMS_KEY, buildLlmsTxt({ ...head.value, sections }));
      if (isErr(llms)) return llms;
    }
    if (sitemapOn) {
      const sitemap =
        entries.length > 0
          ? await write(SITEMAP_KEY, buildSitemapXml(sitemapUrls(entries, deps.defaultLocale)))
          : await discard(SITEMAP_KEY);
      if (isErr(sitemap)) return sitemap;
    }
    if (config.robots !== null) {
      const robots = await write(
        ROBOTS_KEY,
        buildRobotsTxt({
          policy: config.robots.policy,
          extra: config.robots.extra,
          sitemapUrl: hashes.has(SITEMAP_KEY) ? `${config.siteUrl}/${SITEMAP_KEY}` : undefined,
        }),
      );
      if (isErr(robots)) return robots;
    }
    return ok({
      entries: entries.length,
      ...(unrendered.value ? { skipped: true } : {}),
      ...(waiting === 0 ? {} : { waiting: true }),
      seen: list,
      files: filesDigest(hashes),
      again,
    });
  };

  const exportIndexes: IndexFiles["exportIndexes"] = () =>
    files.locked(async () => {
      for (let round = 1; ; round++) {
        if (deps.stopping()) return err(stoppedFailure());
        const records = await deps.records.all();
        if (isErr(records)) return records;
        const collected = await collect();
        if (isErr(collected)) return collected;
        const search = await searchFiles.prune(collected.value);
        const exported = await writeIndexes(collected.value, records.value);
        if (isErr(exported)) return exported;
        const { again, ...count } = exported.value;
        if (again && round < WRITE_ROUNDS) continue;
        if (count.skipped !== true) logUnmatched();
        return isErr(search) ? search : ok(count);
      }
    }, "indexes");

  const exportLlmsFull = createLlmsFull({
    blobs,
    logger,
    files,
    prefix: config.prefix,
    siteOrigin,
    collect,
    header,
    sections: sectionsOf,
    publishedExists: () => deps.publishedExists(),
    interleave: () => deps.interleave(),
    stopping: () => deps.stopping(),
  });

  return {
    exportIndexes,
    exportLlmsFull: async (alone) =>
      deps.stopping() ? err(stoppedFailure()) : config.llms.full ? exportLlmsFull(alone) : ok({ entries: 0 }),
    exportSearchIndex: (alone) => searchFiles.exportAll(alone),
    removeLeftovers,
    compare: async () => [await compareOwn(), await searchFiles.compare()],
    header,
    seen,
    digests,
  };
}
