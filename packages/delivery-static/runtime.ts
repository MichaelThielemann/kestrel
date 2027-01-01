import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { createIndexFiles } from "./indexes.ts";
import type { BackgroundLoop } from "./loop.ts";
import type { Config } from "./types.ts";
import { createBase } from "./base.ts";
import { createChanges } from "./changes.ts";
import { createCommit } from "./commit.ts";
import type { unreadReport } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { createCopies } from "./copies.ts";
import { createDatafiles } from "./datafiles.ts";
import type { MediaProviders } from "./datamedia.ts";
import type { DataSource } from "./dataplan.ts";
import { createDependents } from "./dependents.ts";
import { createDepsets } from "./depsets.ts";
import { createExportfiles } from "./exportfiles.ts";
import { createFoundFiles } from "./foundfiles.ts";
import { createLateUploads } from "./lateuploads.ts";
import { createMarking } from "./marking.ts";
import { createMediaChanges } from "./mediachanges.ts";
import { createOrphans } from "./orphans.ts";
import { createFailures } from "./failures.ts";
import { createRemoval } from "./removal.ts";
import { createRender } from "./render.ts";
import { createRetries } from "./retries.ts";
import { createScheduler } from "./scheduler.ts";
import { createServedAt } from "./servedat.ts";
import type { SearchCollectionPlan } from "./searchplan.ts";
import { createUndelivered } from "./undelivered.ts";
import { createWaitingPages } from "./waitingpages.ts";

/** An export that reads the stored HTML and runs in the background loop once no render is due. */
export interface DeferredExport {
  requested: boolean;
  retryAt: number | null;
  failures: number;
}

/** When the data files of one collection are due in the background loop. */
export interface DataWindow {
  dueAt: number;
  failures: number;
}

export interface RuntimeState {
  abandoned: number;
  stopping: boolean;
  indexesWindowAt: number | null;
  indexesRetryAt: number | null;
  indexesFailures: number;
  /** When `delivery.pathsChanged` is due, with `dependencies.render: "background"`. */
  pathsWindowAt: number | null;
  pathsFailures: number;
  llmsFull: DeferredExport;
  search: DeferredExport;
  /** The collections whose data files wait for an export, with `dependencies.render: "background"`. */
  dataDue: Map<string, DataWindow>;
  /** This process has asked for every data file once. */
  dataStarted: boolean;
  renderStarts: number;
  rendersInFlight: number;
  buildChecked: boolean;
  orphansDone: boolean;
  orphansSkipLogged: boolean;
  undeliveredWaitLogged: boolean;
  copiesRecorded: boolean;
  /** `retryStale` gave deleted outputs new attempts to remove their files, which the background loop makes. */
  deletedRearmed: boolean;
  /** Per output file, how often this process began or ended writing it, and the status row it wrote it for last, `null` while it replaces the output of another row. */
  outputWrites: Map<string, { count: number; rowId: string | null }>;
  loop: BackgroundLoop | undefined;
}

export function createState(): RuntimeState {
  return {
    abandoned: 0,
    stopping: false,
    indexesWindowAt: null,
    indexesRetryAt: null,
    indexesFailures: 0,
    pathsWindowAt: null,
    pathsFailures: 0,
    llmsFull: { requested: false, retryAt: null, failures: 0 },
    search: { requested: false, retryAt: null, failures: 0 },
    dataDue: new Map(),
    dataStarted: false,
    renderStarts: 0,
    rendersInFlight: 0,
    buildChecked: false,
    orphansDone: false,
    orphansSkipLogged: false,
    undeliveredWaitLogged: false,
    copiesRecorded: false,
    deletedRearmed: false,
    outputWrites: new Map(),
    loop: undefined,
  };
}

/** Everything the delivery modules share: the validated configuration, the providers and the mutable run state. */
export interface Env extends MediaProviders {
  config: Config;
  content: Content;
  site: Site;
  renderer: Renderer;
  blobs: Blobstore;
  db: Persistence;
  logger: Logger;
  events: Events | undefined;
  now: () => number;
  dependencies: Config["dependencies"];
  model: ReturnType<Content["model"]>;
  locales: readonly string[];
  siteUrl: string | undefined;
  robots: Parameters<typeof createIndexFiles>[0]["robots"];
  claimTtlMs: number;
  /** Whether other processes can write the database. */
  sharedStore: boolean;
  /** When this process set the module up; whatever an earlier process left unfinished is older. */
  startedAt: number;
  deliveredTypes: string[];
  deliveredLocales: string[];
  /** What the data files of each collection are built from, by collection. */
  data: ReadonlyMap<string, DataSource>;
  searchCollections: readonly SearchCollectionPlan[];
  uploadedAssets: Set<string>;
  warnedUnread: Set<string>;
  /** Logs that an entry stands in no output because of a value that is too large. */
  leftOut: ReturnType<typeof unreadReport>;
  state: RuntimeState;
}

/** The delivery modules, wired to one another: a module reaches the others through `rt` when it runs, never while it is created. */
export class Runtime {
  readonly base: ReturnType<typeof createBase>;
  readonly servedat: ReturnType<typeof createServedAt>;
  readonly removal: ReturnType<typeof createRemoval>;
  readonly lateuploads: ReturnType<typeof createLateUploads>;
  readonly retries: ReturnType<typeof createRetries>;
  readonly failures: ReturnType<typeof createFailures>;
  readonly depsets: ReturnType<typeof createDepsets>;
  readonly changes: ReturnType<typeof createChanges>;
  readonly marking: ReturnType<typeof createMarking>;
  readonly commit: ReturnType<typeof createCommit>;
  readonly render: ReturnType<typeof createRender>;
  readonly copies: ReturnType<typeof createCopies>;
  readonly waitingpages: ReturnType<typeof createWaitingPages>;
  readonly foundfiles: ReturnType<typeof createFoundFiles>;
  readonly exportfiles: ReturnType<typeof createExportfiles>;
  readonly datafiles: ReturnType<typeof createDatafiles>;
  readonly mediachanges: ReturnType<typeof createMediaChanges>;
  readonly scheduler: ReturnType<typeof createScheduler>;
  readonly dependents: ReturnType<typeof createDependents>;
  readonly orphans: ReturnType<typeof createOrphans>;
  readonly undelivered: ReturnType<typeof createUndelivered>;

  readonly env: Env;

  constructor(env: Env) {
    this.env = env;
    this.base = createBase(this);
    this.servedat = createServedAt(this);
    this.removal = createRemoval(this);
    this.lateuploads = createLateUploads(this);
    this.retries = createRetries(this);
    this.failures = createFailures(this);
    this.depsets = createDepsets(this);
    this.changes = createChanges(this);
    this.marking = createMarking(this);
    this.commit = createCommit(this);
    this.copies = createCopies(this);
    this.render = createRender(this);
    this.waitingpages = createWaitingPages(this);
    this.foundfiles = createFoundFiles(this);
    this.exportfiles = createExportfiles(this);
    this.datafiles = createDatafiles(this);
    this.mediachanges = createMediaChanges(this);
    this.scheduler = createScheduler(this);
    this.dependents = createDependents(this);
    this.orphans = createOrphans(this);
    this.undelivered = createUndelivered(this);
  }
}
