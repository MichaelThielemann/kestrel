import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Config, Media } from "./types.ts";
import { Runtime } from "./runtime.ts";
import { prepareEnv } from "./setup.ts";

export { MAX_ORIGIN_CHARS, TEXT_ORIGIN_KINDS, type TextOrigin, type TextOriginKind } from "./textOrigin.ts";
export { suffixedName, safeName, nameFor, publishedFileOf, urlNameOf, canonicalIdOf, publicTreeOf, publicUrlOf } from "./names.ts";

export { COLLECTION, FOLDERS, LEGACY_KEYS, ITEMS_SCHEMA, LEGACY_KEYS_SCHEMA, STRIPPABLE_TYPES, UNSTRIPPABLE_TYPES, TEXT_FIELDS, SORTABLE, MEDIA_KINDS } from "./constants.ts";
export { matchesMediaKind, sortItems, keyFor, parseProvenance, checkPlainText, safeFolder } from "./helpers.ts";
export type { MediaCode, MediaError, Origin, Provenance, Texts, MediaStatus, MediaItem, MetadataState, MetadataStatus, PublicMediaItem, TextField, TextOrigins, TextPatch, PublicCopyConfig, Config, TrashSkipReason, TrashOutcome, MoveFailure, MoveFailures, MoveOutcome, RestoreOutcome, TrashedItem, TrashListOptions, SortField, MediaKind, ListOptions, Reconciliation, PublicSync, StripStoredOutcome, Upload, Media } from "./types.ts";

export async function createMediaDefault(config: Config, blobs: Blobstore, db: Persistence, logger: Logger, now: () => number = Date.now): Promise<Media> {
  const rt = new Runtime(await prepareEnv(config, blobs, db, logger, now));

  await rt.lifecycle.startup();

  return rt.engine.api;
}
