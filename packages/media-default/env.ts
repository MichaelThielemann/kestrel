import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Config } from "./types.ts";

export interface Env {
  config: Config;
  blobs: Blobstore;
  db: Persistence;
  logger: Logger;
  now: () => number;
  fallbackLocale: string;
  retentionMs: number;
}

export interface State {
  sanitizedRuns: Set<string>;
}
