import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Result } from "@michaelthielemann/kestrel/result";
import type { Config, Job } from "./types.ts";
import type { SessionOpener } from "./session.ts";
import type { Slots } from "./slots.ts";
import type { Walk } from "./sync.ts";
import type { WaitingRun } from "./runs.ts";
import type { Size, SizeRow } from "./sizes.ts";

export interface Env {
  config: Config;
  blobs: Blobstore;
  /** How many writes `blobs` has taken so far. */
  writes: () => number;
  db: Persistence;
  logger: Logger;
  library: MediaFiles;
  /** What the provider of the originals says of their bytes; without it no replaced original is noticed. */
  views: MediaView | undefined;
  openSession: SessionOpener;
  /** The oriented dimensions of an original, or `null` when it cannot be decoded. */
  readHeader: (
    mediaId: string,
    original: Uint8Array,
  ) => Promise<Result<{ width: number; height: number } | null, KestrelError>>;
  /** Ends the render processes, if there are any. */
  endRenders: () => Promise<void>;
  bus: Events | undefined;
  now: () => number;
  /** A start on a copy of the data, which starts no work of its own. */
  localStart: boolean;
  baseSizes: Size[];
  baseSource: "default" | "config";
  maxAttempts: number;
  writerId: string;
}

export interface State {
  effective: SizeRow[];
  registrySeen: boolean;
  /** Set when the process begins to stop: no further render, sync job or repair starts. */
  quiesced: boolean;
  closed: boolean;
  currentJobId: string | null;
  loopActive: boolean;
  /** The run of the sync job that goes on with the next chunk while a picture the store refused is undecided. */
  walk: Walk | null;
  stopRequested: boolean;
  idleWaiters: Array<() => void>;
  claims: number;
  starting: Promise<Result<Job, KestrelError>> | null;
  placingQueue: Set<Promise<void>>;
  calls: Set<Promise<unknown>>;
  itemTails: Map<string, Promise<void>>;
  detections: Set<Promise<void>>;
  slots: Slots;
  waitingRuns: Map<string, WaitingRun>;
  removing: Map<string, number>;
}
