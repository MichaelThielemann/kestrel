import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Config } from "./types.ts";

export interface Env {
  config: Config;
  blobs: Blobstore;
  /** How many writes `blobs` has taken so far. */
  writes: () => number;
  db: Persistence;
  logger: Logger;
  now: () => number;
  /** A start on a copy of the data, which leaves the deletes the deployed app did not finish to that app. */
  localStart: boolean;
  fallbackLocale: string;
  retentionMs: number;
}

export interface State {
  sanitizedRuns: Set<string>;
}
