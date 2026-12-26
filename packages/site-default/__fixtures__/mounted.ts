import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { routeWith, routesConfig } from "../routes.ts";

const FIELDS: ContentModel["types"][string]["fields"] = { slug: { type: "slug", localized: true }, title: { type: "text", localized: true }, status: { type: "enum", options: ["draft", "published"], localized: true } };

/** Pages with parents and posts, which `settings.mounts` can put below a page. */
export const modelOf = (locales: string[]): ContentModel => ({
  locales,
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: { ...FIELDS, parent: { type: "ref", to: "pages" } } }, posts: { kind: "multi", fields: FIELDS }, settings: { kind: "single", fields: { mounts: { type: "json" } } } },
});

const PAGES = routeWith({ home: "home", parentField: "parent", liveWhen: { status: "published" } });

/** The posts stand at the top level. */
export const TOP_LEVEL = routesConfig({ routes: { pages: PAGES, posts: routeWith({ liveWhen: { status: "published" } }) }, mounts: { type: "settings", field: "mounts" } });

/** The posts stand below the page `settings.mounts` names, so every one of their paths differs from `TOP_LEVEL`. */
export const MOUNTED = routesConfig({ routes: { pages: PAGES, posts: routeWith({ liveWhen: { status: "published" }, mount: true }) }, mounts: { type: "settings", field: "mounts" } });

/** A store that calls `stand` once the process holds the lock of a rebuild, and before it stores anything. */
export const stallingWithLock = (stand: () => Promise<void> | void) => (db: Persistence): Persistence => {
  let isStalled = false;
  const updateMany: Persistence["updateMany"] = async (collection, filter, patch) => {
    const moved = await db.updateMany(collection, filter, patch);
    const isTaken = !isStalled && isRecord(filter) && filter.id === "build" && isRecord(patch) && patch.ref !== null;
    if (isTaken) isStalled = true;
    if (isTaken) await stand();
    return moved;
  };
  return new Proxy(db, { get: (target, name, receiver): unknown => (name === "updateMany" ? updateMany : Reflect.get(target, name, receiver)) });
};
