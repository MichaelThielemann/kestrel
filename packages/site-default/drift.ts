import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { eachEntryPage, runPaced, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { RoutesConfig } from "./routes.ts";
import type { PathSources } from "./sources.ts";
import { byIds, need } from "./store.ts";
import { docKey, DOCS, eachInParts, rowId, splitKey, type DocRow, type PathTable } from "./table.ts";

/** Answers whether an entry or a mount changed without its stored paths, by the time of each entry's last change. */
export function createDriftCheck({
  db,
  content,
  config,
  locales,
  sources,
  table,
}: {
  db: Persistence;
  content: Content;
  config: RoutesConfig;
  locales: readonly string[];
  sources: PathSources;
  table: PathTable;
}): (pace: Pace) => Promise<boolean> {
  async function isDrifted(type: string, id: string): Promise<boolean> {
    const stamps = async (): Promise<string> => {
      const rows = await byIds<DocRow>(
        db,
        DOCS,
        locales.map((locale) => rowId(type, id, locale)),
      );
      return JSON.stringify([...new Set(rows.map((row) => row.updatedAt))]);
    };
    for (;;) {
      const before = await stamps();
      const doc = config.routes[type] ? need(await content.get(type, id), "content@1") : null;
      if ((await stamps()) === before) return before !== JSON.stringify(doc === null ? [] : [doc.updatedAt]);
    }
  }

  return async (pace) => {
    const seen = new Set<string>();
    let found = false;
    for (const type of Object.keys(config.routes)) {
      const walked = await eachEntryPage(content, type, { pace }, async (page) => {
        for (const { id, updatedAt } of page) {
          seen.add(docKey(type, id));
          if (table.rowsOf(type, id)[0]?.updatedAt !== updatedAt) found ||= await isDrifted(type, id);
        }
        return ok(found ? "stop" : undefined);
      });
      need(walked, "content@1");
      if (found) return true;
    }
    const unseen: string[] = [];
    await runPaced(
      eachInParts(table.documentTimes(), ([key]) => void (seen.has(key) || unseen.push(key))),
      pace,
    );
    for (const key of new Set(unseen)) {
      await pace();
      const { type, id } = splitKey(key);
      if (await isDrifted(type, id)) return true;
    }
    const mounts = sources.contentMounts(await sources.storedMounts());
    const kept = await sources.readMounts();
    return Object.keys(mounts).some((type) => mounts[type] !== kept[type]);
  };
}
