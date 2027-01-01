import type { z } from "zod";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { DeliveredPath, DocumentLocale } from "@michaelthielemann/kestrel-contracts/deliveredPaths";
import type { KestrelError, Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { ImageVariants } from "@michaelthielemann/kestrel-contracts/images";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer, RenderWithheld } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site, SiteError } from "@michaelthielemann/kestrel-contracts/site";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { ObservedRead } from "@michaelthielemann/kestrel/reads";
import type { DependencyKind } from "./keys.ts";
import type { IndexFile, IndexFileName, SearchIndexFile } from "./indexes.ts";
import type { configSchema } from "./module.ts";
import type { DeliveryReason } from "./reasons.ts";

export type Config = z.output<typeof configSchema>;
export type TypeConfig = Config["types"][string];
export type DependenciesConfig = Config["dependencies"];

export type State = "live" | "error" | "draft" | "withheld";
export type RowState = State | "deleted";

export type DeliveryError = KestrelError<"TRANSIENT">;

type WithoutKind<T> = T extends unknown ? Omit<T, "kind"> : never;

export type WithheldReason = RenderWithheld["reason"];

/** Why the renderer does not show an address, and for `redirected` where it leads. */
export type Withheld = WithoutKind<RenderWithheld>;

/** `filesKept` says that the files of the last render are still stored under the address. */
export type WithheldStatus = Withheld & { filesKept: boolean };

/** A status row as stored. `version` is compared on every status write; `deleted` rows are tombstones and never leave this module. */
export interface StatusRow extends Document {
  type: string;
  docId: string;
  locale: string;
  state: RowState;
  path: string | null;
  /**
   * The blob key each format wrote for this row's live or error output; `null` when they are not recorded yet. On a
   * `draft` or `error` row without a `path` that has some, they are the files the start found at the address of a
   * published page without a status row, as after the delivery state was lost: this row did not write them, no address
   * is served by it, and they go when the page is withdrawn, deleted or rendered at another address. A failed render
   * keeps them.
   */
  writtenKeys: Record<string, string> | null;
  /** Per key of `writtenKeys` the sha256 (hex) its content can have as this row's own last render left it, of the unpacked content for a gzip copy: several after a write that failed, none when the file is known to hold the output of another page. A key without an entry, and `null` on a row stored without the column, is unknown. Read it with `hashesOf`, since it holds only while `sourceRowVersion` equals `version`. */
  writtenHashes?: Record<string, string[]> | null;
  error: string | null;
  /** Set while `state` is `withheld`; a tombstone keeps it. */
  withheld?: Withheld | null;
  publishedAt: number | null;
  updatedAt: number;
  /** See `PublishStatus.sourceUpdatedAt`; holds only while `sourceRowVersion` equals `version`. Absent on a row stored without it. */
  sourceUpdatedAt?: number | null;
  /** The `version` the row had when `sourceUpdatedAt` and `writtenHashes` were written; a release that knows neither raises `version` alone. */
  sourceRowVersion?: number | null;
  version: number | null;
  depSet: string | null;
  depCount: number | null;
  staleAt: number | null;
  staleToken: string | null;
  staleRetryAt: number | null;
  staleAttempts: number | null;
  staleError: string | null;
  /** The {@link DeliveryReason} of `error` and of `staleError`; `null` or absent when it is not known or an earlier release wrote the row. */
  errorReason?: string | null;
  /** See `PublishStatus.failedPath`; `null` once a render has not failed. */
  failedPath?: string | null;
  /** See `PublishStatus.failedAsset`; `null` once a render has not failed at one. */
  failedAsset?: string | null;
  staleReason?: string | null;
  claimedBy: string | null;
  claimedAt: number | null;
  /** Files this output left that are not removed yet: the keys under `path`, with `own` when the output's own row is left out of the check that no other output serves `path`, `expected` when each is removed only while it still has that hash; `null` when none are pending. Files whose removal failed also have `since` when, the `error` and the `reason` the status shows, and `hashed` when the output had recorded the content of every one of them, `notBefore` while files of a moved page stay. */
  pendingRemoval?: Array<{
    path: string;
    keys: string[];
    own: boolean;
    expected?: Record<string, string>;
    hashed?: boolean;
    since?: number;
    error?: string;
    reason?: string;
    notBefore?: number;
  }> | null;
  /** When the first of the `pendingRemoval` entries that wait for their `notBefore` is due; `null` or absent when none waits. */
  removeAt?: number | null;
}

export type PendingRemoval = NonNullable<StatusRow["pendingRemoval"]>[number];

/** The publish status of one output (document × locale) as `readStatus` and `_delivery` report it. */
export interface PublishStatus {
  id: string;
  type: string;
  docId: string;
  locale: string;
  state: State;
  path: string | null;
  error: string | null;
  /** Why `error` came about; absent without one and when its cause is not known. */
  reason?: DeliveryReason;
  /** The address the failed render of `error` or `staleError` was for, which differs from `path` where no file or one of an earlier address is served; absent without a failed render and for a render that had no address. */
  failedPath?: string;
  /** The path of the asset of the renderer, as it named it, when storing that file failed the render; absent when a file of the page failed, or nothing was being stored. */
  failedAsset?: string;
  /** `null` unless `state` is `withheld`. */
  withheld: WithheldStatus | null;
  publishedAt: number | null;
  updatedAt: number;
  /**
   * The `updatedAt` of the document that the render of the stored files, or of the `withheld` answer, read before it
   * called the renderer. A failed render after a `live` or `error` status keeps the value of the files still served; after
   * a `withheld` one it is `null`, also when that kept its files. `null` for a `draft` and when unknown.
   */
  sourceUpdatedAt: number | null;
  /** Marked for a re-render because something its last render read changed. */
  stale: boolean;
  staleSince: number | null;
  /** Marked, and the re-render failed `dependencies.maxAttempts` times. */
  staleFailed: boolean;
  staleError: string | null;
  /** Why `staleError` came about; absent without one and when its cause is not known. */
  staleReason?: DeliveryReason;
  /** How many dependencies the last render recorded; `null` when they are unknown. */
  dependencies: number | null;
}

/** The last run of one export: when it ended, how many entries it wrote, and its error or `null`. */
export interface ExportOutcome {
  at: number;
  entries: number;
  error: string | null;
  /** Why the export failed; absent when it did not and when the cause is not known. */
  reason?: DeliveryReason;
  /** The export wrote neither sitemap.xml nor llms.txt (or llms-full.txt, or a search index file), because published documents exist but none has a rendered output yet. */
  skipped: boolean;
  /** Of an llms-full.txt export, how many pages the file lists without their text because their elements nest too deep to be converted to Markdown; absent when there is none. {@link TypeStatus} names them. */
  withoutText?: number;
}

/** How many served outputs of one type and locale were unpublished because the type or the locale is no longer delivered; `locale` is `""` on a site without locales. */
export interface UndeliveredCount {
  type: string;
  locale: string;
  count: number;
}

export interface DeliveredSet {
  types: string[];
  locales: string[];
  struckTypes: string[];
  struckLocales: string[];
  at: number;
  outputs: UndeliveredCount[];
  /** The version of the full sweep that unpublished every output outside the delivered types and locales; absent on a set recorded before it. */
  sweep?: number;
}

export interface StaleStatus {
  stale: number;
  failed: number;
  rendering: number;
  unknown: number;
  oldestStaleAt: number | null;
  abandoned: number;
  /** The last index export (sitemap.xml, robots.txt, llms.txt), the last llms-full.txt export and the last search index export; `null` before the first run. */
  exports: {
    indexes: ExportOutcome | null;
    llmsFull: ExportOutcome | null;
    search: ExportOutcome | null;
    /** Over every collection of `data.collections`: the latest time, the sum of the entries, and the first error with its collection. */
    data: ExportOutcome | null;
  };
  /** The outputs unpublished since the delivered types or locales last changed, and when; `null` when that change unpublished none. */
  undelivered: { at: number; outputs: UndeliveredCount[] } | null;
  /** The last scan for page outputs no status row owns: when it ran, and how many paths it found; `null` before the first scan. The scan only reports, and its log line names the first 20. */
  orphans: { at: number; count: number } | null;
  /** The withheld outputs by reason, and what `redirectedFiles` does with the files of a redirected address. */
  withheld: { redirected: number; gone: number; redirectedFiles: Config["redirectedFiles"] };
  /** How many renders and deletions of files failed and have not succeeded since; {@link TypeStatus} lists them per type. */
  failures: {
    total: number;
    /** How many outputs of `stale` failed before and are tried again, as opposed to those that wait because something they show changed. */
    retrying: number;
    /** How many of `total` are of a type the content model no longer has, so that no {@link TypeStatus} lists them; the log names them. */
    withoutType: number;
  };
  /** How many addresses still have a file that has to go: those the blob store refused to delete, which `failures` counts too, those it has not answered for, and the pages of a type or language that is no longer delivered until they are taken offline. */
  removals: number;
}

/** What of one type needs a look: each list with the number of all that belong in it. It names entries and addresses of that type alone. */
export interface TypeStatus {
  /** The renders and the deletions of files that failed and have not succeeded since, the 20 newest. */
  failures: { total: number; outputs: FailedOutput[] };
  /** The withheld outputs by reason, the first 20 of each in id order; none for a type that is not delivered. */
  withheld: { redirected: number; gone: number; outputs: WithheldOutput[] };
  /** The pages that llms-full.txt, as its last export wrote it, lists without their text because their elements nest too deep to be converted to Markdown. */
  withoutText: PagesWithoutText;
}

/** Pages of one type: the number of all, and the first 20 in the order of the file. */
export interface PagesWithoutText {
  total: number;
  outputs: Array<{ type: string; docId: string; locale: string; path: string }>;
}

/** A render that failed, or a file that has to go and that the blob store did not delete. */
export interface FailedOutput {
  type: string;
  /** The entry, which may no longer exist when `what` is `"removal"`. */
  docId: string;
  locale: string;
  /** For `"render"` the address of the output, `null` without a public path; for `"removal"` the address that is still online. */
  path: string | null;
  /** For `"render"` the address the failed render was for, as `PublishStatus.failedPath`; absent for a `"removal"`. */
  failedPath?: string;
  /** For `"render"`, as `PublishStatus.failedAsset`. */
  failedAsset?: string;
  what: "render" | "removal";
  /** The error as the publish status has it, with as many of its lines as fit into 1000 characters; a last line `<n> more` counts the others. */
  error: string;
  /** Why `error` came about; absent when its cause is not known. */
  reason?: DeliveryReason;
  since: number;
  /** `0` when the attempts are used up or the failure is not repeated; every recovery pass still tries a `"removal"`. */
  attemptsLeft: number;
}

export type WithheldOutput = { type: string; docId: string; locale: string; path: string } & WithheldStatus;

/** One data file as `readData` answers it; `name` is `<locale>.json` or `<locale>.<part>.json`. */
export type DataExportFile = SearchIndexFile;

export interface OutputTarget {
  type: string;
  docId: string;
  locale: string;
}

export interface Delivery {
  publish(type: string, id: string): Promise<Result<PublishStatus[], DeliveryError>>;
  unpublish(type: string, id: string): Promise<Result<number, DeliveryError>>;
  status(type: string, id: string): Promise<Result<PublishStatus[], DeliveryError>>;
  publishAll(
    type: string,
  ): Promise<Result<{ documents: number; live: number; errors: number; withheld: number }, DeliveryError>>;
  /** Writes sitemap.xml, robots.txt and llms.txt from the status rows and the published documents, and records the outcome. With `search.enabled` it also takes every page out of the search index files that is no longer listed, without waiting for a render. */
  exportIndexes(): Promise<Result<{ entries: number }, DeliveryError>>;
  /** Writes llms-full.txt from the stored HTML when `llms.full` is set, and records the outcome. */
  exportLlmsFull(): Promise<Result<{ entries: number }, DeliveryError>>;
  /** Writes the search index file of every delivered locale from the stored HTML when `search.enabled` is set, and records the outcome. */
  exportSearchIndex(): Promise<Result<{ entries: number }, DeliveryError>>;
  /** Writes the data files of `collection`, or of every collection in `data.collections`, from the stored documents, and removes the files of collections that are no longer listed. */
  exportData(collection?: string): Promise<Result<{ entries: number }, DeliveryError>>;
  /** With `data.collections`, first asks for the data files that show `type`. Marks every `live` or `error` output whose last render read one of `ids` of `type`, a list `type`'s store now puts one of them in, a link whose path changed, or nothing known. An output that links to a document whose files still lie at the linked path is marked when they leave it. */
  markDependents(type: string, ids: readonly string[]): Promise<Result<{ marked: number }, DeliveryError>>;
  /** Marks the outputs of every delivered locale of every moved document, whichever of its locales moved, since each output embeds the paths of all locales; every output whose last render linked to one of them at a path that changed is marked once the document is delivered at its new path. A move costs one render per delivered locale of each moved document. */
  markMoved(moves: readonly MovedPath[]): Promise<Result<{ marked: number }, DeliveryError>>;
  /** Marks the `live`, `error` and gone outputs of delivered types at one of `paths`; redirected ones are marked by `markWithheld`. */
  markPaths(paths: readonly string[]): Promise<Result<{ marked: number }, DeliveryError>>;
  /** Marks every output of a delivered type that is withheld for `reason`, and every render still under way that ends withheld for it. */
  markWithheld(reason: WithheldReason): Promise<Result<{ marked: number }, DeliveryError>>;
  /** The paths of every `live`, `error` and `withheld` output of a delivered type and locale, each once. */
  servedPaths(): Promise<Result<{ paths: string[] }, DeliveryError>>;
  /** Where the files of each of `documents` lie at this moment, in their order; `delivered: false` for a type or a language that is not delivered. */
  deliveredPaths(documents: readonly DocumentLocale[]): Promise<Result<DeliveredPath[], DeliveryError>>;
  /** Marks every output of a delivered type, creating a marked `draft` row for each document and locale without one. */
  markAll(type: string): Promise<Result<{ marked: number }, DeliveryError>>;
  /** Marks every output of every delivered type when `build` differs from the stored one or `databaseRestoredAt` names a restore not handled yet, then stores both. */
  checkBuild(
    build: string,
    databaseRestoredAt?: number | null,
  ): Promise<Result<{ changed: boolean; restored: boolean; marked: number }, DeliveryError>>;
  /** Renders one marked output under a claim; a failed render answers `Err` after recording the attempt on the row. */
  republishOutput(target: OutputTarget): Promise<Result<{ rendered: boolean; state: State | null }, DeliveryError>>;
  /** Asks for an index export and, with `llms.full` or `search.enabled`, an llms-full.txt or a search index export, without running any of them here; also for the data files that show the path of a page, and the first time in a process for all of them. */
  requestIndexes(): Promise<Result<void, DeliveryError>>;
  /** With `dependencies.render: "background"`, asks for every data file about a second later, and for an index export when `unlistedPaths` or the search options differ from those of the last export or a collection has left `data.collections`. */
  exportChangedOptions(): void;
  /** Raises `delivery.pathsChanged` about a second later, once in a process: the one before may have ended between a render and the event. Does nothing in a local start. */
  announcePathsAfterStart(): void;
  /** The recovery pass; it also asks for the export of the index files, llms-full.txt, the search index and the data files of a collection, each while its last export failed or used another configuration, other pages or other stored entries, or while a file may hold anything but what that export wrote. The first time in a process it asks for all data files. `undelivered` lists the outputs this pass unpublished because their type or locale is no longer delivered. */
  resumeStale(): Promise<
    Result<
      {
        released: number;
        swept: number;
        dispatched: number;
        aged: number;
        orphans: number;
        undelivered: UndeliveredCount[];
      },
      DeliveryError
    >
  >;
  retryStale(): Promise<Result<{ retried: number }, DeliveryError>>;
  /** Counts over every type; it names no entry and no address of one. */
  readStaleStatus(): Promise<Result<StaleStatus, DeliveryError>>;
  /** Throws for a type `hasType` does not know. */
  readTypeStatus(type: string): Promise<Result<TypeStatus, DeliveryError>>;
  /** Whether the content model has the type, delivered or not. */
  hasType(type: string): boolean;
  /** Reads one index file under the prefix as the last export stored it, `null` when none is there; it never starts an export. */
  readIndexFile(name: IndexFileName): Promise<Result<IndexFile | null, DeliveryError>>;
  /** Reads `_search/<file>` under the prefix as the last export stored it, `file` being `<locale>.json` of a delivered locale; `null` for any other name, without `search.enabled` and when none is there. It never starts an export. */
  readSearchIndex(file: string): Promise<Result<SearchIndexFile | null, DeliveryError>>;
  /** Builds the data file `file` of `collection` from the stored documents, byte for byte as an export writes it; `null` for a collection that is not listed and for a name no part has. */
  readData(collection: string, file: string): Promise<Result<DataExportFile | null, DeliveryError>>;
  /** Stops the background loop; exports that start afterwards answer `TRANSIENT`. */
  close(): Promise<void>;
}

/** A document's reachable path in one locale before and after a run, as `site.pathsMoved` reports it. */
export interface MovedPath {
  type: string;
  id: string;
  locale: string;
  from: string | null;
  to: string | null;
}

export interface DeliveryDeps {
  content: Content;
  /** Knows what the site declares inside `json` fields: anything else in them stands in no output. Without it everything counts as declared. */
  completeness?: Completeness | undefined;
  /** With `pathsCurrent`, no links are resolved while it fails, so nothing is rendered from older paths. */
  site: Site & { pathsCurrent?: () => Promise<Result<void, SiteError>> };
  renderer: Renderer;
  blobs: Blobstore;
  db: Persistence;
  logger: Logger;
  /** Required with `dependencies.render: "events"`. */
  events?: Events | undefined;
  /** Required, with `mediaView`, when `data.collections` names files of the media library. */
  media?: MediaFiles | undefined;
  mediaView?: MediaView | undefined;
  /** The rendered sizes of those files; without it they have none. */
  images?: ImageVariants | undefined;
  /** Picks the robots.txt policy when `robots.policy` is not set: `allow` for `production`, otherwise `disallow`. Defaults to `process.env.NODE_ENV`. */
  nodeEnv?: string | undefined;
  /** A start on a copy of the data: no background loop runs and no stored files are searched, so the files of the deployed site stay as they are; what is due stays recorded. */
  localStart?: boolean;
  /** Whether other processes can write the database; a render then looks at the stored paths again before files are removed. */
  sharedStore?: boolean;
}

export interface DependencyRow extends Document {
  type: string;
  docId: string;
  locale: string;
  output: string;
  kind: DependencyKind;
  depType: string;
  depId: string | null;
  depLocale: string | null;
  filter: Record<string, unknown> | null;
  rules: Record<string, unknown> | null;
  path: string | null;
}

export type SetState = "pending" | "current" | "retired";

export interface DependencySet extends Document {
  output: string;
  keys: string[];
  createdAt: number;
  state: SetState | null;
  replaces: string | null;
}

export interface ChangeRow extends Document {
  type: string;
  ids: string[];
}

export interface StateRow extends Document {
  value: string | null;
  seq: number | null;
  updatedAt: number | null;
}

/** What a status says about a render that failed; `reason` is `null` when its cause is not known. */
export interface Failure {
  error: string;
  reason: DeliveryReason | null;
  /** The asset of the renderer that could not be stored. */
  asset?: string;
}

export type Target = { path: string | null } & (
  | ({ state: "error" } & Failure)
  | ({ error: null } & (
      | { state: "draft" }
      | { state: "live"; sourceUpdatedAt: number }
      | { state: "withheld"; withheld: Withheld; sourceUpdatedAt: number }
    ))
);

export type SetPlan =
  | { kind: "none" }
  | { kind: "empty" }
  | { kind: "known"; reads: ObservedRead[]; rendererReads: ObservedRead[] }
  | { kind: "failure"; reads: ObservedRead[] };

export interface Work {
  renderPath: string | null;
  written: Record<string, string>;
  set: SetPlan;
  failure: Failure | null;
  /** The address a failed render was for; absent without one. */
  attempted?: string | null;
  /** What was noted before the first upload; absent when nothing was uploaded. */
  upload?: RenderUpload;
  /** `writtenHashes` for the keys this render uploaded. */
  hashes?: Record<string, string[]>;
}

/** What a render is about to store at a path, noted before its first upload and dropped once its status row and its files agree and the pages that link to it are marked; without keys for a render that uploads nothing. */
export interface RenderUpload {
  path: string;
  keys: string[];
  /** The sha256 (hex) of the content per key; of the unpacked content for a gzip copy. */
  hashes: Record<string, string>;
  output: { type: string; docId: string; locale: string };
}

/** The note of one render while its row is stored: `stored` when it lies in the database, `settled` while nothing is left to do for it. */
export interface RenderNote {
  readonly id: string;
  stored: boolean;
  settled: boolean;
}

export interface Change {
  type: string;
  ids: readonly string[];
}

export interface Flight {
  since: number;
}

export interface RenderOutcome {
  status: PublishStatus | null;
  failure: Failure | null;
  /** The failure of the store or the database behind `failure`; absent when the render itself failed. */
  cause?: KestrelError;
  /** The document is not published, but another write won against the draft and the output is still served. */
  stillServed?: true;
}
