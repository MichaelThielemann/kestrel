import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import type { IndexEntry } from "./entries.ts";
import type { ExportCount, IndexCollection } from "./indexes.ts";
import {
  BODY_HEADING_OFFSET,
  LLMS_FULL_KEY,
  llmsFullPieces,
  TEXT_LEFT_OUT,
  type LlmsFullPage,
  type LlmsHeader,
} from "./llms.ts";
import { contentOf, parseHtml } from "./html.ts";
import { markdownOf } from "./markdown.ts";
import { filesDigest, stoppedFailure, WRITE_ROUNDS, type OwnedFiles } from "./ownedfiles.ts";
import { unusableHtml } from "./helpers.ts";
import { holdsForeignPage } from "./searchfiles.ts";
import { addWithoutText, type WithoutText } from "./withouttext.ts";

const LLMS_CACHE_CHARS = 8 * 1024 * 1024;

export interface LlmsFullDeps {
  blobs: Blobstore;
  logger: Logger;
  files: OwnedFiles;
  prefix: string;
  /** The origin links are made absolute with. */
  siteOrigin: string | undefined;
  collect(): Promise<Result<IndexCollection, KestrelError>>;
  header(): Promise<Result<LlmsHeader, KestrelError>>;
  sections<T>(entries: readonly IndexEntry[], map: (entry: IndexEntry) => T): Array<{ heading: string; items: T[] }>;
  /** Whether a document is published in a delivered locale; asked while no page is rendered. */
  publishedExists(): Promise<Result<boolean, KestrelError>>;
  interleave(): Promise<void>;
  stopping(): boolean;
}

interface PageBody {
  revision: string | undefined;
  key: string | undefined;
  size: number;
  hash: string;
  body: string;
  tooDeep: boolean;
  missingMain: boolean;
}

type ReadPage = (entry: IndexEntry) => Promise<Result<PageBody | "missing" | "foreign", KestrelError>>;

/** Writes llms-full.txt from the stored HTML of the rendered pages, and removes it while there is none. With `alone` it does not let other due work run between two pages. */
export function createLlmsFull(deps: LlmsFullDeps): (alone?: boolean) => Promise<Result<ExportCount, KestrelError>> {
  const { blobs, logger, files } = deps;
  const converted = new Map<string, PageBody>();
  let convertedChars = 0;

  const forget = (rowId: string): void => {
    const known = converted.get(rowId);
    if (known === undefined) return;
    converted.delete(rowId);
    convertedChars -= known.body.length;
  };

  const matches = (page: PageBody | undefined, entry: IndexEntry): page is PageBody =>
    page !== undefined &&
    entry.revision !== undefined &&
    entry.htmlKey !== undefined &&
    page.revision === entry.revision &&
    page.key === entry.htmlKey &&
    !holdsForeignPage(entry, page.hash);

  const pageReader = (): ReadPage => {
    const read = new Map<string, PageBody>();
    let sizes: Map<string, number> | undefined;
    return async (entry) => {
      const own = read.get(entry.rowId);
      if (matches(own, entry)) return ok(own);
      const known = converted.get(entry.rowId);
      if (matches(known, entry)) {
        if (sizes === undefined) {
          const listed = await blobs.list(deps.prefix);
          sizes = isErr(listed) ? new Map() : new Map(listed.value.map((file) => [file.key, file.size]));
        }
        if (entry.htmlKey !== undefined && sizes.get(entry.htmlKey) === known.size) {
          read.set(entry.rowId, known);
          return ok(known);
        }
      }
      forget(entry.rowId);
      const stored = await entry.html();
      if (isErr(stored)) return stored;
      if (stored.value === null) return ok("missing");
      const { text, hash } = stored.value;
      if (holdsForeignPage(entry, hash)) return ok("foreign");
      const { content, hasMain } = contentOf(parseHtml(text));
      const markdown = markdownOf(content, {
        ...(deps.siteOrigin === undefined ? {} : { siteUrl: deps.siteOrigin }),
        headingOffset: BODY_HEADING_OFFSET,
      });
      const body = markdown ?? TEXT_LEFT_OUT;
      const page: PageBody = {
        revision: entry.revision,
        key: entry.htmlKey,
        size: Buffer.byteLength(text),
        hash,
        body,
        tooDeep: markdown === null,
        missingMain: !hasMain,
      };
      read.set(entry.rowId, page);
      if (
        entry.revision !== undefined &&
        entry.htmlKey !== undefined &&
        convertedChars + body.length <= LLMS_CACHE_CHARS
      ) {
        converted.set(entry.rowId, page);
        convertedChars += body.length;
      }
      return ok(page);
    };
  };

  const write = async (readPage: ReadPage): Promise<Result<ExportCount & { again?: boolean }, KestrelError>> => {
    if (deps.stopping()) return err(stoppedFailure());
    const basis = await files.record(LLMS_FULL_KEY);
    if (isErr(basis)) return basis;
    const collected = await deps.collect();
    if (isErr(collected)) return collected;
    const { candidates, seen } = collected.value;
    const entries = collected.value.entries.filter(({ waits }) => waits !== true);
    if (candidates === 0) {
      const unrendered = await deps.publishedExists();
      if (isErr(unrendered)) return unrendered;
      const discarded = await files.discard(LLMS_FULL_KEY, basis.value);
      if (isErr(discarded)) return discarded;
      return ok({
        entries: 0,
        ...(unrendered.value ? { skipped: true } : {}),
        seen: seen.html,
        files: filesDigest([]),
        again: discarded.value,
      });
    }
    const head = await deps.header();
    if (isErr(head)) return head;
    let missingMain = false;
    const withoutText: WithoutText = new Map();
    const pages = new Map<IndexEntry, LlmsFullPage>();
    for (const entry of entries) {
      if (deps.stopping()) return err(stoppedFailure());
      const page = await readPage(entry);
      if (isErr(page)) return page;
      let body = "";
      const effect = "llms-full.txt lists the page without its text";
      if (page.value === "missing") logger.error(...unusableHtml(entry, "missing", effect));
      else if (page.value === "foreign") logWarn(logger, ...unusableHtml(entry, "foreign", effect));
      else {
        if (page.value.tooDeep) {
          logWarn(logger, ...unusableHtml(entry, "too-deep", effect));
          addWithoutText(withoutText, entry);
        }
        body = page.value.body;
        missingMain ||= page.value.missingMain;
      }
      pages.set(entry, {
        title: entry.title,
        url: entry.url,
        ...(entry.description === undefined ? {} : { description: entry.description }),
        body,
      });
    }
    const current = new Set(entries.map((entry) => entry.rowId));
    for (const rowId of [...converted.keys()]) if (!current.has(rowId)) forget(rowId);
    if (missingMain) logger.info("delivery/static: rendered output without <main>, llms-full.txt uses the whole body");
    const sections = deps
      .sections(entries, (entry) => pages.get(entry))
      .map(({ heading, items }) => ({ heading, pages: items.filter((page) => page !== undefined) }));
    const written = await files.put(LLMS_FULL_KEY, llmsFullPieces({ ...head.value, sections }), "", basis.value);
    if (isErr(written)) return written;
    const { hash, again } = written.value;
    return ok({
      entries: entries.length,
      seen: seen.html,
      files: filesDigest([[LLMS_FULL_KEY, hash]]),
      withoutText,
      again,
    });
  };

  return async (alone = false) => {
    const collected = await deps.collect();
    if (isErr(collected)) return collected;
    const readPage = pageReader();
    for (const entry of collected.value.entries) {
      if (entry.waits === true) continue;
      if (!alone) await deps.interleave();
      if (deps.stopping()) return err(stoppedFailure());
      const page = await readPage(entry);
      if (isErr(page)) return page;
    }
    return files.locked(async () => {
      for (let round = 1; ; round++) {
        const written = await write(readPage);
        if (isErr(written)) return written;
        const { again = false, ...count } = written.value;
        if (!again || round >= WRITE_ROUNDS) return ok(count);
      }
    }, LLMS_FULL_KEY);
  };
}
