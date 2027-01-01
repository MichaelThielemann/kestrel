import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { eachEntryPage, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { satisfiesFilter } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Mounts, Route, RoutesConfig } from "./routes.ts";
import { need } from "./store.ts";
import { META, type Base, type MetaRow } from "./table.ts";

export interface PathSourcesDeps {
  config: RoutesConfig;
  content: Content;
  db: Persistence;
  locales: readonly string[];
  defaultLocale: string;
}

/** What the paths are computed from: the slugs, parents and publication of the documents, and the pages the collections are mounted on. */
export interface PathSources {
  routeOf: (type: string) => Route;
  localeOption: (locale: string) => { locale?: string };
  /** What `content@1` says about `type/id`, one base per locale, `null` when there is no such document. */
  readBases: (type: string, id: string) => Promise<Base[] | null>;
  /** The bases of every document of a routed type; `read` hears how many documents each part held. */
  readAllBases: (pace: Pace, read: (documents: number) => void) => Promise<Base[]>;
  /** How many documents the routed types hold. */
  countDocuments: () => Promise<number>;
  /** The mounts the stored paths were computed with. */
  readMounts: () => Promise<Mounts>;
  writeMounts: (mounts: Mounts) => Promise<void>;
  /** The mount assignment as the settings document holds it. */
  storedMounts: () => Promise<Record<string, unknown>>;
  /** Whether the assignment `raw` names another page for a type than the stored one, whatever configuration stored it. */
  movesMounts: (raw: Record<string, unknown>) => Promise<boolean>;
  /** The page of every mountable type a mount assignment names. */
  contentMounts: (raw: Record<string, unknown>) => Mounts;
}

const MOUNT = "mount:";

function slugValue(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function parentOf(doc: ContentDocument, route: Route): string | null {
  return route.parentField === null ? null : slugValue(doc[route.parentField]);
}

export function createPathSources({ config, content, db, locales, defaultLocale }: PathSourcesDeps): PathSources {
  const localeOption = (locale: string) => (locale === "" ? {} : { locale });
  const mountable = Object.entries(config.routes)
    .filter(([, route]) => route.mount)
    .map(([type]) => type);

  function routeOf(type: string): Route {
    const route = config.routes[type];
    if (!route) throw new Error(`site/default: "${type}" is not a routed type`);
    return route;
  }

  async function readBases(type: string, id: string): Promise<Base[] | null> {
    const route = routeOf(type);
    const own = new Map<string, string | null>();
    let stamp: { createdAt: number; updatedAt: number; parent: string | null } | null = null;
    for (const locale of locales) {
      const doc = need(await content.get(type, id, localeOption(locale)), "content@1");
      if (!doc) return null;
      stamp = { createdAt: doc.createdAt, updatedAt: doc.updatedAt, parent: parentOf(doc, route) };
      own.set(locale, slugValue(doc[route.slugField]));
    }
    if (!stamp) return null;
    const bases: Base[] = [];
    for (const locale of locales) {
      const live = need(
        await satisfiesFilter(content, type, id, locale === "" ? undefined : locale, route.liveWhen),
        "content@1",
      );
      const ownSlug = own.get(locale) ?? null;
      bases.push({ type, docId: id, locale, own: ownSlug, slug: ownSlug, live, ...stamp });
    }
    return bases;
  }

  async function basesOf(type: string, route: Route, page: readonly ContentDocument[], pace: Pace): Promise<Base[]> {
    const ids = page.map((doc) => doc.id);
    const among = async (filter: Record<string, unknown>, locale: string): Promise<ContentDocument[]> => {
      await pace();
      return need(
        await content.list(type, { ...filter, id: { in: ids } }, { ...localeOption(locale), limit: ids.length }),
        "content@1",
      ).items;
    };
    const bases: Base[] = [];
    for (const locale of locales) {
      const docs = locale === defaultLocale ? page : await among({}, locale);
      const live =
        Object.keys(route.liveWhen).length === 0
          ? null
          : new Set((await among(route.liveWhen, locale)).map((doc) => doc.id));
      for (const doc of docs) {
        const slug = slugValue(doc[route.slugField]);
        bases.push({
          type,
          docId: doc.id,
          locale,
          own: slug,
          slug,
          live: live === null || live.has(doc.id),
          parent: parentOf(doc, route),
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
        });
      }
    }
    return bases;
  }

  return {
    routeOf,
    localeOption,
    readBases,

    async readAllBases(pace, read) {
      const bases: Base[] = [];
      for (const [type, route] of Object.entries(config.routes)) {
        const walked = await eachEntryPage(content, type, { pace, ...localeOption(defaultLocale) }, async (page) => {
          if (page.length > 0) bases.push(...(await basesOf(type, route, page, pace)));
          read(page.length);
          return ok();
        });
        need(walked, "content@1");
      }
      return bases;
    },

    async countDocuments() {
      let total = 0;
      for (const type of Object.keys(config.routes))
        total += need(await content.list(type, {}, { limit: 1 }), "content@1").total;
      return total;
    },

    async readMounts() {
      const out: Mounts = {};
      for (const type of mountable)
        out[type] = need(await db.findOne<MetaRow>(META, { id: `${MOUNT}${type}` }), "persistence@2")?.ref ?? null;
      return out;
    },

    async writeMounts(mounts) {
      for (const [type, ref] of Object.entries(mounts)) {
        const id = `${MOUNT}${type}`;
        const row = need(await db.findOne<MetaRow>(META, { id }), "persistence@2");
        if (row?.ref === ref) continue;
        if (row === null) {
          const created = await db.createOne<MetaRow>(META, { id, hash: null, value: null, ref });
          if (created.ok || created.error.code !== "CONFLICT") {
            need(created, "persistence@2");
            continue;
          }
        }
        need(await db.updateOne<MetaRow>(META, id, { ref }), "persistence@2");
      }
    },

    async storedMounts() {
      if (!config.mounts) return {};
      const doc = need(await content.get(config.mounts.type), "content@1");
      const value = doc?.[config.mounts.field];
      return typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value))
        : {};
    },

    async movesMounts(raw) {
      const rows = need(await db.findMany<MetaRow>(META, { id: { gte: MOUNT } }), "persistence@2").items.filter(
        ({ id }) => id.startsWith(MOUNT),
      );
      const kept = new Map(rows.map(({ id, ref }) => [id.slice(MOUNT.length), ref]));
      return [...new Set([...kept.keys(), ...Object.keys(raw)])].some(
        (type) => slugValue(raw[type]) !== (kept.get(type) ?? null),
      );
    },

    contentMounts: (raw) => Object.fromEntries(mountable.map((type) => [type, slugValue(raw[type])])),
  };
}
