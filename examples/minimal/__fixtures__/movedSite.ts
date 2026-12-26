import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boot, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import blobstoreModule from "@michaelthielemann/kestrel-blobstore-filesystem";
import contentModule from "@michaelthielemann/kestrel-content-default";
import deliveryModule from "@michaelthielemann/kestrel-delivery-static";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import redirectsModule from "@michaelthielemann/kestrel-redirects-default";
import rendererModule from "@michaelthielemann/kestrel-renderer-plain";
import siteModule from "@michaelthielemann/kestrel-site-default";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { TriggerConfig } from "@michaelthielemann/kestrel/defineConfig";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { customFailure, err } from "@michaelthielemann/kestrel-contracts/errors";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";

export interface MovedSiteOptions {
  dir: string;
  queued: boolean;
  /** The addresses whose render fails; a test changes the set while the site runs. */
  failing?: ReadonlySet<string>;
  /** Whether the redirects wait for the delivery; true by default. */
  asking?: boolean;
  /** Called before each render, with the address it is for. */
  onRender?: (path: string) => void;
  /** How long the delivery and the queue bundle their requests. */
  delayMs?: number;
  /** The languages of the pages, the default one first; none by default. */
  locales?: string[];
  modules?: Partial<Record<"persistence" | "blobs" | "delivery" | "site", ModuleDefinition>>;
  /** After how long a failed re-render is tried again; an hour by default, which no test waits for. */
  retrySeconds?: number;
  /** Whether other processes work on the same database. */
  shared?: boolean;
  /** Further settings of the delivery; by default the files of a moved page go at once. */
  delivery?: Record<string, unknown>;
  /** Who renders an output that shows a changed document; `events` needs `queued`. */
  render?: "background" | "events";
  logger?: Logger;
}

export interface Answer {
  status: 200 | 301 | 404;
  to?: string;
  title?: string;
}

interface Input {
  id?: string;
  locale?: string;
  payload?: Record<string, unknown>;
}

export interface MovedSite {
  kestrel: Kestrel;
  /** How often redirects.json was written. */
  writes(): number;
  run<T>(pipeline: string, input?: Input): Promise<T>;
  attempt(pipeline: string, input?: Input): ReturnType<Kestrel["run"]>;
  create(slug: string, more?: Record<string, unknown>): Promise<string>;
}

const ASK = "delivery.deliveredPaths";

function pipelinesOf(asking: boolean, queued: boolean) {
  const ask = asking ? [ASK] : [];
  return [
    definePipeline({ name: "createPage", steps: [{ atomic: ["content.create:pages", "site.indexPath:pages"] }, "site.announcePaths", "events.emit:page.saved"] }),
    definePipeline({ name: "updatePage", steps: [{ atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths", "events.emit:page.saved"] }),
    definePipeline({ name: "deletePage", steps: [{ atomic: ["content.remove:pages", "site.indexPath:pages"] }, "site.announcePaths", "events.emit:page.saved"] }),
    definePipeline({ name: "saveOnly", steps: [{ atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"] }),
    definePipeline({ name: "publishPage", steps: ["delivery.publish:pages", "delivery.requestIndexes"] }),
    definePipeline({ name: "pageDependents", steps: ["delivery.markDependents:pages"] }),
    definePipeline({ name: "publishAllPages", steps: ["delivery.publishAll:pages", ...ask, "redirects.export", "delivery.requestIndexes"] }),
    definePipeline({ name: "resumePaths", steps: ["site.resumePaths"] }),
    definePipeline({ name: "resumeStale", steps: ["delivery.resumeStale"] }),
    definePipeline({ name: "republishOutput", steps: ["delivery.republishOutput"] }),
    definePipeline({ name: "refreshIndexes", steps: ["delivery.exportIndexes"] }),
    definePipeline({ name: "pathsMovedDelivery", steps: ["delivery.markMoved"] }),
    definePipeline({ name: "pathsMovedRedirects", steps: ["redirects.recordMoves", "redirects.requestRefresh"] }),
    definePipeline({ name: "refreshRedirects", steps: [...ask, "redirects.skipCurrent", "redirects.export"] }),
    definePipeline({ name: "setRedirects", steps: ["redirects.validate", "content.set:redirects", ...ask, "redirects.export"] }),
    definePipeline({ name: "renderRedirects", steps: [...ask, "redirects.render"] }),
    definePipeline({ name: "listAutoRedirects", steps: [...ask, "redirects.listAuto"] }),
    definePipeline({ name: "resolvePage", steps: ["redirects.lookup", "site.resolve:pages?status=published"] }),
    definePipeline({ name: "readLinked", steps: ["site.resolve:pages?status=published", "site.resolveLinks:pages?status=published"] }),
    definePipeline({ name: "pageStatus", steps: ["delivery.readStatus:pages"] }),
    ...(queued ? [definePipeline({ name: "queueStatus", steps: ["events.readQueueStatus"] })] : []),
  ];
}

function triggersOf(asking: boolean, render: "background" | "events"): TriggerConfig[] {
  return [
    { event: "page.saved", pipeline: "publishPage" },
    { event: "page.saved", pipeline: "pageDependents" },
    { event: "site.pathsMoved", pipeline: "pathsMovedRedirects" },
    { event: "site.pathsMoved", pipeline: "pathsMovedDelivery" },
    { event: "redirects.stale", pipeline: "refreshRedirects" },
    ...(asking ? [{ event: "delivery.pathsChanged", pipeline: "refreshRedirects" }] : []),
    ...(render === "events" ? [{ event: "delivery.outputStale", pipeline: "republishOutput" }, { event: "delivery.indexesStale", pipeline: "refreshIndexes" }] : []),
    { cron: "0 0 1 1 *", pipeline: "refreshRedirects" },
  ];
}

/** `module` with a renderer that refuses the addresses in `failing`. */
function failingRenderer(module: ModuleDefinition, failing: ReadonlySet<string>, onRender: (path: string) => void): ModuleDefinition {
  return {
    ...module,
    async setup(config, deps) {
      const renderer = boundaryCast<Renderer>(await module.setup(config, deps), "host");
      const render: Renderer["render"] = async (input) => {
        onRender(input.path);
        return failing.has(input.path) ? err(customFailure("RENDER_FAILED", 502, `cannot render ${input.path}`)) : renderer.render(input);
      };
      return { ...renderer, render };
    },
  };
}

/** Moves what the delivery of a stopped site has recorded as waiting `ms` into the past. */
export function letTimePass(dir: string, ms: number): void {
  const db = new DatabaseSync(join(dir, "site.db"));
  try {
    db.prepare(`UPDATE delivery_publish_status SET claimedAt = claimedAt - :ms, staleAt = staleAt - :ms, staleRetryAt = staleRetryAt - :ms`).run({ ms });
  } finally {
    db.close();
  }
}

/** A site with published pages, their static files and the automatic redirects beside them, stored in `dir`. */
export async function bootMovedSite({ dir, queued, failing = new Set(), asking = true, onRender = () => {}, delayMs = 50, locales, modules: replaced = {}, logger = silentLogger, shared = false, retrySeconds = 3600, delivery = { movedFilesSeconds: 0 }, render = "background" }: MovedSiteOptions): Promise<MovedSite> {
  const localized = locales === undefined ? {} : { localized: true };
  const fields = { slug: { type: "slug", required: true, ...localized }, title: { type: "text", required: true, ...localized }, body: { type: "richtext" }, parent: { type: "ref", to: "pages" }, status: { type: "enum", options: ["draft", "published"], ...localized } };
  const hook: [string, ModuleDefinition, Record<string, unknown>] = queued ? ["queue", eventsQueue, { pollMs: 10, lockTtlSeconds: 1, backoffSeconds: [1], relayPipelines: [], delayMs: { refreshRedirects: delayMs } }] : ["direct", eventsDirect, {}];
  const modules: Array<[string, ModuleDefinition, Record<string, unknown>]> = [
    ["persistence", replaced.persistence ?? persistenceModule, { file: join(dir, "site.db"), allowConcurrentProcesses: shared }],
    ["blobs", replaced.blobs ?? blobstoreModule, { root: join(dir, "blobs") }],
    ["events", eventsInmemory, {}],
    hook,
    ["content", contentModule, { ...(locales === undefined ? {} : { locales, defaultLocale: locales[0] }), types: { pages: { kind: "multi", fields }, redirects: { kind: "single", fields: { rules: { type: "json" } } } } }],
    ["site", replaced.site ?? siteModule, { routes: { pages: { parentField: "parent", liveWhen: { status: "published" } } } }],
    ["renderer", failingRenderer(rendererModule, failing, onRender), {}],
    ["delivery", replaced.delivery ?? deliveryModule, { types: { pages: {} }, precompress: false, sitemap: false, robots: false, dependencies: { render, indexesDelayMs: delayMs, backoffSeconds: [retrySeconds] }, ...delivery }],
    ["redirects", redirectsModule, { waitForDelivery: asking }],
  ];
  const kestrel = await boot({
    config: { modules: modules.map(([use, , config]) => ({ use, config })), triggers: triggersOf(asking, render), http: null },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: pipelinesOf(asking, queued),
    logger,
  });
  let writes = 0;
  kestrel.observe({ stepEnd: ({ step }) => void (step === "redirects.export" && (writes += 1)) });
  await kestrel.start();
  const attempt: MovedSite["attempt"] = (pipeline, { id, locale, payload } = {}) => kestrel.run(pipeline, { trigger: { kind: "http", name: "test" }, ...(id === undefined ? {} : { params: { id, ...(locale === undefined ? {} : { locale }) } }), ...(payload === undefined ? {} : { payload }) });
  const run = async <T>(pipeline: string, input?: Input): Promise<T> => {
    const done = await attempt(pipeline, input);
    if (done.status !== 200) throw new Error(`${pipeline} answered ${done.status}: ${done.error ?? ""}`);
    return boundaryCast<T>(done.result, "json");
  };
  return {
    kestrel,
    writes: () => writes,
    run,
    attempt,
    create: async (slug, more = {}) => (await run<{ id: string }>("createPage", { payload: { slug, title: slug, status: "published", ...more } })).id,
  };
}

/** The rules of redirects.json in `dir`, or `null` without the file. */
export function storedRules(dir: string): Array<{ from: string; target: string }> | null {
  const file = join(dir, "blobs", "redirects.json");
  return existsSync(file) ? boundaryCast<Array<{ from: string; target: string }>>(JSON.parse(readFileSync(file, "utf8")), "json") : null;
}

/** What a host answers that knows nothing but the stored files and redirects.json. */
export function staticAnswer(dir: string, path: string): Answer {
  const rule = (storedRules(dir) ?? []).find(({ from }) => from === path);
  if (rule !== undefined) return { status: 301, to: rule.target };
  const file = join(dir, "blobs", path, "index.html");
  if (!existsSync(file)) return { status: 404 };
  return { status: 200, title: /<title>([^<]*)<\/title>/.exec(readFileSync(file, "utf8"))?.[1] ?? "" };
}

/** The addresses the links in the stored file of the page at `path` lead to. */
export function linksOf(dir: string, path: string): string[] {
  const file = join(dir, "blobs", path, "index.html");
  return existsSync(file) ? [...readFileSync(file, "utf8").matchAll(/href=\\&quot;([^\\]*)\\&quot;/g)].map(([, address = ""]) => address) : [];
}
