import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { MARKABLE, PAGE, STATUS } from "./constants.ts";
import { nextTurn } from "./encoding.ts";
import type { IndexCandidate } from "./entries.ts";
import { keyFor, reservedMatch, transientOnly } from "./helpers.ts";
import { statusIdOf } from "./keys.ts";
import { isRemovalMark } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError, StatusRow } from "./types.ts";

type Visit = (page: IndexCandidate[]) => Promise<Result<void, KestrelError>>;

/** The pages that are online although no status row serves them, as after the delivery state was lost. */
export interface WaitingPages {
  /**
   * Visits each published page of `type` that still waits for its first render while its HTML file is stored, at the
   * address the render would have. It waits while it has no status row or has attempts left, and as long as no page has a
   * rendered output at all. Pages that are withheld or were unpublished are not among them, nor is one at the address of
   * another output. Visits nothing once an index export has listed rendered pages only. With `only`, it visits the pages
   * of one locale, or those of them in `ids`.
   */
  visit(type: string, visit: Visit, only?: { locale: string; ids: readonly string[] | undefined }): Promise<Result<void, DeliveryError>>;
}

export function createWaitingPages(rt: Runtime): WaitingPages {
  const { config, content, site, blobs, db, dependencies, model, deliveredTypes, deliveredLocales } = rt.env;
  const { attemptsOf, dbFailure, pagedRows, siteRules } = rt.base;
  let stored: ReadonlySet<string> | undefined;

  const storedPages = async (): Promise<Result<ReadonlySet<string>, DeliveryError>> => {
    if (stored !== undefined) return ok(stored);
    const listed = await blobs.list(config.prefix);
    if (isErr(listed)) return err(transientOnly(listed.error, "blobstore@1"));
    stored = new Set(listed.value.map(({ key }) => key).filter((key) => key.endsWith("index.html")));
    return ok(stored);
  };

  const servedPages = async (): Promise<Result<{ keys: ReadonlySet<string>; isAnyRendered: boolean }, DeliveryError>> => {
    const keys = new Set<string>();
    let isAnyRendered = false;
    const listed = await pagedRows({ state: { in: [...MARKABLE, "withheld"] }, path: { ne: null } }, async (rows) => {
      await nextTurn();
      for (const row of rows) {
        if (row.path !== null) keys.add(keyFor(config.prefix, row.path, "html"));
        isAnyRendered ||= row.state !== "withheld" && deliveredTypes.includes(row.type) && deliveredLocales.includes(row.locale);
      }
      return ok();
    });
    return isErr(listed) ? listed : ok({ keys, isAnyRendered });
  };

  const hasAttemptsLeft = (row: StatusRow): boolean => row.staleToken !== null && !isRemovalMark(row.staleToken) && attemptsOf(row) < dependencies.maxAttempts;

  const visit: WaitingPages["visit"] = async (type, visitPage, only) => {
    const recovered = await rt.exportfiles.hasRecovered();
    if (isErr(recovered)) return recovered;
    if (recovered.value) {
      stored = undefined;
      return ok();
    }
    const files = await storedPages();
    const served = await servedPages();
    if (isErr(served)) return served;
    const isOnlyFile = (key: string): boolean => !served.value.keys.has(key);
    if (!isErr(files) && ![...files.value].some(isOnlyFile)) return ok();
    const waits = (row: StatusRow | undefined): boolean => row === undefined || (row.path === null && row.state !== "withheld" && row.state !== "deleted" && (!served.value.isAnyRendered || hasAttemptsLeft(row)));
    const rules = siteRules(type);
    const isSingle = model.types[type]?.kind === "single";
    const wanted = only?.ids === undefined ? {} : { in: [...only.ids] };
    const idsAfter = (last: string | undefined): Filter => (last === undefined && only?.ids === undefined ? {} : { id: { ...wanted, ...(last === undefined ? {} : { gt: last }) } });
    for (const locale of only === undefined ? deliveredLocales : [only.locale]) {
      const within = locale === "" ? {} : { locale };
      for (let last: string | undefined; ; ) {
        await nextTurn();
        const page = await content.list(type, { ...rules.filter, ...idsAfter(last) }, { ...within, ...(isSingle ? {} : { sort: { id: "asc" } }), limit: PAGE });
        if (isErr(page)) return err(transientOnly(page.error, "content@1"));
        const { items } = page.value;
        const known = await db.findMany<StatusRow>(STATUS, { type, locale, docId: { in: items.map(({ id }) => id) } }, { limit: PAGE });
        if (isErr(known)) return err(dbFailure(known.error));
        const rows = new Map(known.value.items.map((row) => [row.docId, row]));
        const waiting: IndexCandidate[] = [];
        for (const doc of items) {
          const path = waits(rows.get(doc.id)) ? site.pathOf(type, doc, { ...within, rules }) : null;
          if (path === null || !isOnlyFile(keyFor(config.prefix, path, "html")) || reservedMatch(path, config.reservedPaths) !== undefined) continue;
          waiting.push({ rowId: statusIdOf(type, doc.id, locale), type, docId: doc.id, locale, path, state: "error", waits: true, version: "", source: "", html: async () => ok(null) });
        }
        if (waiting.length > 0 && isErr(files)) return files;
        const visited = await visitPage(waiting.filter(({ path }) => !isErr(files) && files.value.has(keyFor(config.prefix, path, "html"))));
        if (isErr(visited)) return err(transientOnly(visited.error, "index export"));
        last = items.at(-1)?.id;
        if (items.length < PAGE || last === undefined || isSingle) break;
      }
    }
    return ok();
  };

  return { visit };
}
