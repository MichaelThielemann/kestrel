import { join } from "node:path";
import { boot, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import blobstoreModule from "@michaelthielemann/kestrel-blobstore-filesystem";
import contentModule from "@michaelthielemann/kestrel-content-default";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import redirectsModule from "@michaelthielemann/kestrel-redirects-default";
import siteModule from "@michaelthielemann/kestrel-site-default";
import type { TriggerConfig } from "@michaelthielemann/kestrel/defineConfig";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";

export interface RedirectSiteOptions {
  dir: string;
  queued: boolean;
  /** How long the queue holds a request back. */
  delayMs?: number;
}

export interface RedirectSite {
  kestrel: Kestrel;
  /** The pipelines that ran `redirects.export` to its end, in order. */
  exports: string[];
  /** How often a pipeline started; `hearRecorded` is the one on `redirects.autoRecorded`. */
  started(pipeline: "refreshRedirects" | "hearRecorded"): number;
  run(pipeline: string, input?: { id?: string; payload?: Record<string, unknown> }): Promise<unknown>;
}

const PIPELINES = [
  definePipeline({ name: "createPage", steps: [{ atomic: ["content.create:pages", "site.indexPath:pages"] }, "site.announcePaths"] }),
  definePipeline({ name: "updatePage", steps: [{ atomic: ["content.update:pages", "site.indexPath:pages"] }, "site.announcePaths"] }),
  definePipeline({ name: "resumePaths", steps: ["site.resumePaths"] }),
  definePipeline({ name: "pathsMovedRedirects", steps: ["redirects.recordMoves", "redirects.requestRefresh"] }),
  definePipeline({ name: "refreshRedirects", steps: ["redirects.skipCurrent", "events.emit:redirects.autoRecorded", "redirects.export"] }),
  definePipeline({ name: "hearRecorded", steps: ["redirects.render"] }),
];

const TRIGGERS: TriggerConfig[] = [
  { event: "site.pathsMoved", pipeline: "pathsMovedRedirects" },
  { event: "redirects.stale", pipeline: "refreshRedirects" },
  { event: "redirects.autoRecorded", pipeline: "hearRecorded" },
  { cron: "0 0 1 1 *", pipeline: "refreshRedirects" },
];

/** A site with pages, automatic redirects and the bundled export of redirects.json, stored in `dir`. */
export async function bootRedirectSite({ dir, queued, delayMs = 200 }: RedirectSiteOptions): Promise<RedirectSite> {
  const fields = { slug: { type: "slug", required: true }, title: { type: "text", required: true } };
  const delivery: [string, ModuleDefinition, Record<string, unknown>] = queued
    ? ["queue", eventsQueue, { pollMs: 10, lockTtlSeconds: 1, backoffSeconds: [1], relayPipelines: [], delayMs: { refreshRedirects: delayMs } }]
    : ["direct", eventsDirect, {}];
  const modules: Array<[string, ModuleDefinition, Record<string, unknown>]> = [
    ["persistence", persistenceModule, { file: join(dir, "site.db") }],
    ["blobs", blobstoreModule, { root: join(dir, "blobs") }],
    ["events", eventsInmemory, {}],
    delivery,
    ["content", contentModule, { types: { pages: { kind: "multi", fields }, redirects: { kind: "single", fields: { rules: { type: "json" } } } } }],
    ["site", siteModule, { routes: { pages: {} } }],
    ["redirects", redirectsModule, {}],
  ];
  const kestrel = await boot({
    config: { modules: modules.map(([use, , config]) => ({ use, config })), triggers: TRIGGERS, http: null },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: queued ? [...PIPELINES, definePipeline({ name: "queueStatus", steps: ["events.readQueueStatus"] })] : PIPELINES,
    logger: silentLogger,
  });
  const exports: string[] = [];
  const starts: string[] = [];
  kestrel.observe({
    stepEnd: ({ step, pipeline }) => void (step === "redirects.export" && exports.push(pipeline)),
    runStart: ({ pipeline }) => void starts.push(pipeline),
  });
  await kestrel.start();
  return {
    kestrel,
    exports,
    started: (pipeline) => starts.filter((name) => name === pipeline).length,
    async run(pipeline, { id, payload } = {}) {
      const done = await kestrel.run(pipeline, { trigger: { kind: "http", name: "test" }, ...(id === undefined ? {} : { params: { id } }), ...(payload === undefined ? {} : { payload }) });
      if (done.status !== 200) throw new Error(`${pipeline} answered ${done.status}: ${done.error ?? ""}`);
      return done.result;
    },
  };
}
