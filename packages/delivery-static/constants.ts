import { LLMS_FULL_KEY, LLMS_KEY } from "./llms.ts";
import type { RowState } from "./types.ts";

export const SITEMAP_KEY = "sitemap.xml";
export const ROBOTS_KEY = "robots.txt";

export const STATUS = "delivery_publish_status";
export const DEPENDENCIES = "delivery_dependencies";
export const DEPENDENCY_SETS = "delivery_dependency_sets";
export const STATE = "delivery_state";
export const CHANGES = "delivery_changes";

/** Raised through `events@1` for every marked output with `dependencies.render: "events"`; its data carries `coalesceKey`. */
export const OUTPUT_STALE = "delivery.outputStale";
/** Raised through `events@1` by `delivery.requestIndexes` and `delivery.resumeStale` with `dependencies.render: "events"`; its data carries `coalesceKey: "indexes"`. */
export const INDEXES_STALE = "delivery.indexesStale";
/** Raised through `events@1` with `dependencies.render: "events"` and `llms.full`, by `delivery.requestIndexes` and after a re-render; its data carries `coalesceKey: "llms"`. */
export const LLMS_STALE = "delivery.llmsStale";

/** Raised through `events@1` with `dependencies.render: "events"` and `search.enabled`, by `delivery.requestIndexes` and after a re-render; its data carries `coalesceKey: "search"`. */
export const SEARCH_STALE = "delivery.searchStale";

/** Raised through `events@1` with `dependencies.render: "events"` and `data.collections`, once per collection whose data files show a change; its data carries the collection as `type` and `coalesceKey: "data:<type>"`. */
export const DATA_STALE = "delivery.dataStale";

/** Raised through `events@1` once renders changed at which address an output is served; its data carries `coalesceKey: "paths"`. */
export const PATHS_CHANGED = "delivery.pathsChanged";

export const PAGE = 100;
export const MARK_CHUNK = 200;
export const ROW_PAGE = 500;
export const LOOP_BATCH = 5;
/** The shortest wait before a re-render that found the stored paths being replaced runs again. */
export const PATHS_WAIT_MS = 1000;
export const START_EXPORT_DELAY_MS = 1000;
export const RESUME_MIN_AGE_MS = 60_000;
export const UNPUBLISH_TRIES = 5;
export const LLMS_COALESCE_KEY = "llms";
export const INDEXES_COALESCE_KEY = "indexes";
export const SEARCH_COALESCE_KEY = "search";
export const PATHS_COALESCE_KEY = "paths";
export const BUILD = "build";
export const ORPHANS = "orphans";
export const COPIES = "precompress";
export const COPY_SUFFIX = ".gz";
export const COPY_SOURCE = /\.(?:html?|css|m?js|json|xml|svg|txt|md)$/;
export const RESTORE = "restore";
export const ORPHAN_CANDIDATES = "orphans:candidates";
export const ORPHAN_SCAN = "orphans:scan";
export const ORPHAN_SCAN_PATHS = 20;
export const INDEXES_OUTCOME = "export:indexes";
export const LLMS_FULL_OUTCOME = "export:llmsFull";
export const SEARCH_OUTCOME = "export:search";
/** The state row of each index file's record. */
export const INDEX_FILE_ROWS = {
  [SITEMAP_KEY]: "sitemap",
  [ROBOTS_KEY]: "robots",
  [LLMS_KEY]: "llms",
  [LLMS_FULL_KEY]: "llmsFull",
} as const;
export const SEARCH_FILE = "search-file:";
/** Followed by the collection: how its last data export ended, and what it was built from. */
export const DATA_OUTCOME = "export:data:";
export const DATA_FILE = "data-file:";
/** Followed by the id of an outcome: the options that export last ran with. */
export const APPLIED_OPTIONS = "applied:";
export const PENDING_OPTIONS = "pending";
export const INDEXES_REQUESTED = "export:indexes:requested";
/** Before the row of a file's record: the contents of writes that were given up after `claimTtlSeconds`. */
export const LAPSED = "lapsed:";
export const LOST_RENDER = "lost-render:";
export const KEPT_HASHES = 5;
export const DELIVERED_CONFIG = "delivered-config";
export const DELIVERED_SWEEP = 1;
export const INDEX_FILE = /^index\.([A-Za-z0-9]+)(?:\.gz)?$/;
/** The number of published pages without a row, per type and language, that the last search for their files found none for. */
export const FOUND_FILES = "found-files";
export const SITE_FILES = new Set([ROBOTS_KEY, SITEMAP_KEY, LLMS_KEY]);
export const SEQUENCE = "changes";
export const SEQUENCE_WIDTH = 16;
export const SEQUENCE_TRIES = 100;
export const CHANGE_PAGE = 200;
export const CHANGE_KEEP = 10_000;
export const CHANGE_PRUNE_EVERY = 100;
export const PATH_CHANGE = "/";
export const WITHHELD_CHANGE = "?";
export const MOVED_CHANGE = "_moved/";
export const MARKABLE: RowState[] = ["live", "error"];
export const REMARKABLE: RowState[] = ["live", "error", "withheld"];
export const ALL_OUTPUTS: RowState[] = ["live", "error", "draft", "withheld"];
export const WITHHELD_LISTED = 20;
export const FAILURES_LISTED = 20;
export const WITHOUT_TEXT_LISTED = 20;
