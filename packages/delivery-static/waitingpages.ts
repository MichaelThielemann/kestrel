import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { PAGE, STATUS } from "./constants.ts";
import type { IndexCandidate } from "./entries.ts";
import { reservedMatch, transientOnly } from "./helpers.ts";
import { statusIdOf } from "./keys.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError, StatusRow } from "./types.ts";

type Visit = (page: IndexCandidate[]) => Promise<Result<void, KestrelError>>;

/** The published pages of `type` in the delivered locales, each at the address its render would have, whether or not it has been rendered. Pages that are withheld or were unpublished, and pages without an address, are left out. */
export function createWaitingPages(rt: Runtime): (type: string, visit: Visit) => Promise<Result<void, DeliveryError>> {
  const { config, content, site, db, model, deliveredLocales } = rt.env;
  const { dbFailure, siteRules } = rt.base;

  return async (type, visit) => {
    const rules = siteRules(type);
    const isSingle = model.types[type]?.kind === "single";
    for (const locale of deliveredLocales) {
      const within = locale === "" ? {} : { locale };
      for (let last: string | undefined; ; ) {
        const page = await content.list(type, { ...rules.filter, ...(last === undefined ? {} : { id: { gt: last } }) }, { ...within, ...(isSingle ? {} : { sort: { id: "asc" } }), limit: PAGE });
        if (isErr(page)) return err(transientOnly(page.error, "content@1"));
        const { items } = page.value;
        const offline = await db.findMany<StatusRow>(STATUS, { type, locale, docId: { in: items.map(({ id }) => id) }, state: { in: ["withheld", "deleted"] } }, { limit: PAGE });
        if (isErr(offline)) return err(dbFailure(offline.error));
        const left = new Set(offline.value.items.map(({ docId }) => docId));
        const waiting: IndexCandidate[] = [];
        for (const doc of items) {
          const path = left.has(doc.id) ? null : site.pathOf(type, doc, { ...within, rules });
          if (path === null || reservedMatch(path, config.reservedPaths) !== undefined) continue;
          waiting.push({ rowId: statusIdOf(type, doc.id, locale), type, docId: doc.id, locale, path, state: "error", version: "", source: "", html: async () => ok(null) });
        }
        const visited = await visit(waiting);
        if (isErr(visited)) return err(transientOnly(visited.error, "index export"));
        last = items.at(-1)?.id;
        if (items.length < PAGE || last === undefined || isSingle) break;
      }
    }
    return ok();
  };
}
