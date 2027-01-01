import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { copyKeyOf } from "./compress.ts";
import { COPY_SUFFIX, MARKABLE, PAGE, STATUS } from "./constants.ts";
import { nextTurn } from "./encoding.ts";
import type { IndexCandidate } from "./entries.ts";
import { chunks, isOpened, pageFileOf, reservedMatch, transientOnly } from "./helpers.ts";
import { statusIdOf } from "./keys.ts";
import { isRemovalMark } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError, StatusRow } from "./types.ts";

type Visit = (page: IndexCandidate[]) => Promise<Result<void, KestrelError>>;

/**
 * Visits each published page of `type` that still waits for its first render while a file of a configured format is
 * stored at the address the render would have. It waits while it has no status row, while its first render is under way
 * or it has attempts left, and as long as no page has a rendered output at all. Pages that are withheld or were
 * unpublished are not among them, nor is one at the address of another output, or at or below the directory of another
 * site. Visits nothing once an index export has listed rendered pages only. With `only`, it visits the pages of one
 * locale, or those of them in `ids`.
 */
export type VisitWaiting = (
  type: string,
  visit: Visit,
  only?: { locale: string; ids: readonly string[] | undefined },
) => Promise<Result<void, DeliveryError>>;

/** The pages that are online although no status row serves them, as after the delivery state was lost. */
export interface WaitingPages {
  /**
   * Starts the walk of one export, which reads the addresses of the rendered pages once. It uses the listing of the
   * stored files of an earlier walk only when that listing had the files of every waiting page, since files can be
   * copied in later.
   */
  walk(): VisitWaiting;
  /** The stored files at the address of a page the last walk visited, in the form of `StatusRow.writtenKeys`. */
  filesAt(path: string): Record<string, string>;
  /** Whether the last walk found any stored page of this site. */
  listsPages(): boolean;
}

interface ServedPages {
  paths: ReadonlySet<string>;
  isAnyRendered: boolean;
}

interface StoredPages {
  files: ReadonlyMap<string, Record<string, string>>;
  paths: ReadonlySet<string>;
  found: boolean;
  missed: boolean;
}

export function createWaitingPages(rt: Runtime): WaitingPages {
  const { config, content, site, blobs, db, dependencies, model, deliveredTypes, deliveredLocales } = rt.env;
  const { attemptsOf, dbFailure, pagedRows, siteRules } = rt.base;
  let stored: StoredPages | undefined;

  const storedPages = async (): Promise<Result<StoredPages, DeliveryError>> => {
    if (stored !== undefined) return ok(stored);
    const listed = await blobs.list(config.prefix);
    if (isErr(listed)) return err(transientOnly(listed.error, "blobstore@1"));
    const otherSites = rt.orphans.otherSitesIn(listed.value.map(({ key }) => key));
    const files = new Map<string, Record<string, string>>();
    const paths = new Set<string>();
    for (const { key } of listed.value) {
      const file = pageFileOf(config.prefix, key);
      if (
        file === null ||
        !config.formats.includes(file.extension) ||
        reservedMatch(file.path, otherSites) !== undefined
      )
        continue;
      const isCopy = key.endsWith(COPY_SUFFIX);
      files.set(file.path, { ...files.get(file.path), [isCopy ? copyKeyOf(file.extension) : file.extension]: key });
      if (!isCopy) paths.add(file.path);
    }
    stored = { files, paths, found: false, missed: false };
    return ok(stored);
  };

  const servedPages = async (): Promise<Result<ServedPages, DeliveryError>> => {
    const paths = new Set<string>();
    let isAnyRendered = false;
    const listed = await pagedRows({ state: { in: [...MARKABLE, "withheld"] }, path: { ne: null } }, async (rows) => {
      await nextTurn();
      for (const row of rows) {
        if (row.path !== null) paths.add(row.path);
        isAnyRendered ||=
          row.state !== "withheld" && deliveredTypes.includes(row.type) && deliveredLocales.includes(row.locale);
      }
      return ok();
    });
    return isErr(listed) ? listed : ok({ paths, isAnyRendered });
  };

  const hasAttemptsLeft = (row: StatusRow): boolean =>
    row.staleToken !== null && !isRemovalMark(row.staleToken) && attemptsOf(row) < dependencies.maxAttempts;

  const walk: WaitingPages["walk"] = () => {
    if (stored?.found !== true || stored.missed) stored = undefined;
    let read: ServedPages | undefined;
    return async (type, visitPage, only) => {
      const recovered = await rt.exportfiles.hasRecovered();
      if (isErr(recovered)) return recovered;
      if (recovered.value) {
        stored = undefined;
        return ok();
      }
      const files = await storedPages();
      const served = read === undefined ? await servedPages() : ok(read);
      if (isErr(served)) return served;
      const { paths, isAnyRendered } = (read = served.value);
      const isUnserved = (path: string): boolean => !paths.has(path);
      if (!isErr(files) && ![...files.value.paths].some(isUnserved)) return ok();
      const waits = (row: StatusRow | undefined): boolean =>
        row === undefined ||
        isOpened(row) ||
        (row.path === null &&
          row.state !== "withheld" &&
          row.state !== "deleted" &&
          (!isAnyRendered || hasAttemptsLeft(row)));
      const rules = siteRules(type);
      const isSingle = model.types[type]?.kind === "single";

      const visitBatch = async (locale: string, id: Filter): Promise<Result<string | undefined, DeliveryError>> => {
        await nextTurn();
        const within = locale === "" ? {} : { locale };
        const page = await content.list(
          type,
          { ...rules.filter, ...id },
          { ...within, ...(isSingle ? {} : { sort: { id: "asc" } }), limit: PAGE },
        );
        if (isErr(page)) return err(transientOnly(page.error, "content@1"));
        const { items } = page.value;
        const known = await db.findMany<StatusRow>(
          STATUS,
          { type, locale, docId: { in: items.map((doc) => doc.id) } },
          { limit: PAGE },
        );
        if (isErr(known)) return err(dbFailure(known.error));
        const rows = new Map(known.value.items.map((row) => [row.docId, row]));
        const waiting: IndexCandidate[] = [];
        for (const doc of items) {
          const path = waits(rows.get(doc.id)) ? site.pathOf(type, doc, { ...within, rules }) : null;
          if (path === null || !isUnserved(path) || reservedMatch(path, config.reservedPaths) !== undefined) continue;
          waiting.push({
            rowId: statusIdOf(type, doc.id, locale),
            type,
            docId: doc.id,
            locale,
            path,
            state: "error",
            waits: true,
            version: "",
            source: "",
            html: async () => ok(null),
          });
        }
        if (waiting.length > 0 && isErr(files)) return files;
        const online = waiting.filter(({ path }) => !isErr(files) && files.value.paths.has(path));
        if (!isErr(files)) {
          files.value.found ||= online.length > 0;
          files.value.missed ||= online.length < waiting.length;
        }
        const visited = await visitPage(online);
        if (isErr(visited)) return err(transientOnly(visited.error, "index export"));
        return ok(items.length < PAGE || isSingle ? undefined : items.at(-1)?.id);
      };

      if (only?.ids !== undefined) {
        for (const chunk of chunks(only.ids, PAGE)) {
          const visited = await visitBatch(only.locale, { id: { in: chunk } });
          if (isErr(visited)) return visited;
        }
        return ok();
      }
      for (const locale of only === undefined ? deliveredLocales : [only.locale]) {
        let last = await visitBatch(locale, {});
        while (!isErr(last) && last.value !== undefined) last = await visitBatch(locale, { id: { gt: last.value } });
        if (isErr(last)) return last;
      }
      return ok();
    };
  };

  return { walk, filesAt: (path) => stored?.files.get(path) ?? {}, listsPages: () => (stored?.paths.size ?? 0) > 0 };
}
