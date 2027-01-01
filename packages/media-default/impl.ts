import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Config, Media } from "./types.ts";
import { Runtime } from "./runtime.ts";
import { prepareEnv } from "./setup.ts";

export { MAX_ORIGIN_CHARS, TEXT_ORIGIN_KINDS, type TextOrigin, type TextOriginKind } from "./textOrigin.ts";
export { suffixedName } from "./nameLength.ts";
export { safeName, nameFor } from "./names.ts";
export { publishedFileOf, urlNameOf, canonicalIdOf, publicTreeOf, publicUrlOf } from "./publicNames.ts";

export {
  COLLECTION,
  FOLDERS,
  LEGACY_KEYS,
  ITEMS_SCHEMA,
  LEGACY_KEYS_SCHEMA,
  STRIPPABLE_TYPES,
  UNSTRIPPABLE_TYPES,
  TEXT_FIELDS,
  SORTABLE,
  MEDIA_KINDS,
} from "./constants.ts";
export { MEDIA_REASONS, PURGE_FAILURE_REASONS, TRASH_SKIP_REASONS, type MediaReason } from "./reasons.ts";
export { matchesMediaKind, sortItems, keyFor, parseProvenance, checkPlainText, safeFolder } from "./helpers.ts";
export type {
  MediaCode,
  MediaError,
  Origin,
  Provenance,
  Texts,
  MediaStatus,
  MediaItem,
  MetadataState,
  MetadataStatus,
  PublicMediaItem,
  TextField,
  TextOrigins,
  TextPatch,
  ItemPatch,
  ImportedTexts,
  PublicCopyConfig,
  Config,
  TrashSkipReason,
  TrashOutcome,
  MoveFailure,
  MoveFailures,
  PurgeFailure,
  PurgeFailureReason,
  StripFailure,
  StripFailureReason,
  MoveOutcome,
  RestoreOutcome,
  TrashedItem,
  TrashListOptions,
  SortField,
  MediaKind,
  ListOptions,
  Reconciliation,
  PublicSync,
  StripStoredOutcome,
  Upload,
  Replacement,
  Media,
} from "./types.ts";

export async function createMediaDefault(
  config: Config,
  blobs: Blobstore,
  db: Persistence,
  logger: Logger,
  now: () => number = Date.now,
  options: { localStart?: boolean } = {},
): Promise<Media> {
  const rt = new Runtime(await prepareEnv(config, blobs, db, logger, now, options.localStart === true));

  const api: Media = {
    upload: rt.uploads.upload,
    logLeftOut: rt.uploads.logLeftOut,
    uploadWithId: rt.uploads.uploadWithId,
    planImport: rt.uploads.planImport,
    replace: rt.replacement.replace,
    get: rt.reads.get,
    list: rt.reads.list,
    byIds: rt.reads.byIds,
    folders: rt.editing.folders,
    update: rt.updating.update,
    importTexts: rt.updating.importTexts,
    read: rt.reads.read,
    serveFile: rt.reads.serveFile,
    file: rt.reads.file,
    files: rt.reads.files,
    viewsOf: rt.reads.viewsOf,
    checksumsOf: rt.reads.checksumsOf,
    load: rt.reads.load,
    scan: rt.reads.scan,
    count: rt.reads.count,
    remove: rt.removal.removeItem,
    createFolder: rt.editing.createFolder,
    renameFolder: rt.editing.renameFolder,
    folderItems: rt.editing.folderItems,
    removeFolder: rt.editing.removeFolder,
    trash: rt.trash.trash,
    trashFolder: rt.trash.trashFolder,
    restore: rt.trash.restore,
    listTrash: rt.trash.listTrash,
    trashIds: rt.trash.trashIds,
    selectTrash: rt.trash.selectTrash,
    purge: rt.trash.purge,
    removeTrashed: rt.trash.removeTrashed,
    stripStored: rt.maintenance.stripStored,
    metadataStatus: rt.maintenance.metadataStatus,
    reconcile: rt.maintenance.reconcile,
    syncPublic: rt.maintenance.syncPublic,
    toPublicItem: rt.reads.toPublicItem,
    publicCopyEnabled: rt.maintenance.publicCopyEnabled,
    originalsReplaceable: rt.reads.originalsReplaceable,
    anonymousListAllowed: rt.reads.anonymousListAllowed,
    listLimits: rt.reads.listLimits,
    sanitizesSvg: rt.maintenance.sanitizesSvg,
    attach: rt.lifecycle.attach,
    exportTo: rt.maintenance.exportTo,
  };

  await rt.lifecycle.startup();

  return api;
}
