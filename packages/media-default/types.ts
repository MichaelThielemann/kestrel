import type { Introspection } from "@michaelthielemann/kestrel";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { Document, FindOptions } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { KestrelError, Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { MEDIA_KINDS, SORTABLE, TEXT_FIELDS } from "./constants.ts";
import type { StripResult } from "./stripMetadata.ts";
import type { TextOrigin } from "./textOrigin.ts";
import type { PurgeFailureReason, TrashSkipReason } from "./reasons.ts";

export type { PurgeFailureReason, TrashSkipReason };

export type MediaCode = "VALIDATION" | "NOT_FOUND" | "CONFLICT" | "UNSUPPORTED" | "PAYLOAD_TOO_LARGE" | "TRANSIENT";

export type MediaError = KestrelError<MediaCode>;

export type Origin = "human" | "ai" | "mixed" | "unknown";

export interface Provenance {
  origin: Origin;
  tool?: string;
  model?: string;
  at?: number;
}

export type Texts = Record<string, string>;

/**
 * `removing` is set by the first step of a delete, before any byte is removed; such an item is never ready again.
 * `trashed` hides an item from the library while media@1 still reads it as ready; only a purge ends that.
 */
export type MediaStatus = "uploading" | "ready" | "failed" | "removing" | "trashed";

export interface MediaItem extends Document {
  filename: string;
  folder: string;
  /** `<folder>/<filename>`, unique; `null` while the item is trashed, so its name is free for a new upload. */
  location: string | null;
  contentType: string;
  size: number;
  key: string;
  checksum: string | null;
  /** The sha256 of the bytes as sent when they differ from the stored ones because their metadata was removed; `null` otherwise. */
  sourceChecksum: string | null;
  status: MediaStatus;
  createdAt: number;
  updatedAt: number;
  provenance: Provenance;
  width: number | null;
  height: number | null;
  alt: string | null;
  title: string | null;
  description: string | null;
  /** The origin of `alt`, `title` and `description` in the item's locale; `null` for a text without a recorded origin. */
  textOrigin: TextOrigins;
  /** Whether the stored bytes of this SVG passed `sanitize.svg` before `media.upload` stored them; only then is it published as `image/svg+xml`. `false` for every other type, and for a row that does not carry the field. */
  svgSanitized: boolean;
  /** The time of the move to the trash; `null` unless the item is trashed. */
  trashedAt: number | null;
  /** Rises by one with every move of the item into or out of the trash; `null` for an item that was never moved. */
  trashVersion: number | null;
  /** Whether the stored bytes of a JPEG, PNG, WebP or GIF, or of a format whose metadata cannot be removed, are free of metadata; `null` for every other type. */
  metadataState?: MetadataState | null;
  /** The holder of the claim a call has on the row while it overwrites or deletes the bytes; `null` when none is held. One that is left with a lapsed or missing `replaceUntil` says that the call did not finish, so the stored bytes may not be those of `checksum`. */
  replaceClaim?: string | null;
  /** When the claim lapses, so that a process that stopped cannot hold the row for good; `null` when none is held. */
  replaceUntil?: number | null;
  /** `true` once `replace` has stored another file under the item; missing or `null` as long as it holds the first one. */
  replaced?: boolean | null;
}

/** `pending`: the original may still carry metadata and `media.stripStored` has not looked at it. `cleaned`: its metadata was removed. `clean`: it carried none. `uncleanable`: its format cannot be cleaned, or it cannot be read to its end. A row without a state counts as `pending` for a type in {@link STRIPPABLE_TYPES} and as `uncleanable` for one in {@link UNSTRIPPABLE_TYPES}. */
export type MetadataState = "pending" | "cleaned" | "clean" | "uncleanable";

/** The originals whose metadata is not yet dealt with: how many `media.stripStored` still has to look at, and the ones that cannot be cleaned. */
export interface MetadataStatus {
  pending: number;
  uncleanable: Array<{ id: string; filename: string; contentType: string }>;
}

/** The claim a process holds on a media row while it rewrites the bytes of the item. */
export interface RowClaim {
  /** The row as it is now, or `null` once the claim is no longer this holder's, because it lapsed and another call took the row, or the item was deleted. A claim that is about to lapse is prolonged. An `Err` says nothing about who holds the row. */
  hold(): Promise<Result<MediaItem | null, MediaError>>;
  /** Writes `patch` to the row and lifts the claim in the same update; 0 when the row changed or the claim is no longer the holder's. */
  record(patch: Record<string, unknown>): Promise<Result<number, MediaError>>;
  /** Lifts the claim without recording anything. `written` holds the bytes that were there before the holder overwrote the original, and puts them back; `null` when it wrote nothing. When the original cannot be put back, the row keeps a lapsed claim, which says that its `checksum` may not be that of the stored bytes. */
  giveUp(written: { previous: Uint8Array | null } | null): Promise<void>;
}

/** The item's public shape: no storage key, checksum, status or location. */
export interface PublicMediaItem {
  id: string;
  path: string;
  filename: string;
  folder: string;
  contentType: string;
  size: number;
  createdAt: number;
  updatedAt: number;
  provenance: Provenance;
  width: number | null;
  height: number | null;
  alt: string | null;
  title: string | null;
  description: string | null;
  textOrigin: TextOrigins;
}

export type TextField = (typeof TEXT_FIELDS)[number];

/** The origin of each text field in one locale; `null` where none is recorded. */
export type TextOrigins = Record<TextField, TextOrigin | null>;

export interface TextPatch {
  alt?: string | null;
  title?: string | null;
  description?: string | null;
}

/** The members of an item a change can name; a member left out stays as it is. */
export interface ItemPatch extends TextPatch {
  filename?: string;
  folder?: string;
  provenance?: unknown;
  textOrigin?: unknown;
}

/** What an import made of the texts a file holds for an item in one language. */
export interface ImportedTexts {
  item: MediaItem;
  /** The texts it wrote, because the item had none. */
  written: TextField[];
  /** The texts of the file it left out, because the item holds another one. */
  kept: TextField[];
  /** The texts the item already holds as the file does. */
  same: TextField[];
}

export interface PublicCopyConfig {
  prefix: string;
}

export interface Config {
  allowedTypes: string[];
  deniedTypes: string[];
  maxBytes: number;
  locales: string[];
  defaultLocale?: string | undefined;
  prefix: string;
  publicPath: string;
  publicCopy?: PublicCopyConfig | undefined;
  /** The largest `limit` a list accepts, and the most ids one list by ids reads. */
  maxLimit?: number | undefined;
  /** The page size of a list without `limit`; `maxLimit` when absent. */
  defaultLimit?: number | undefined;
  uploadStaleAfterMs: number;
  anonymousList: "ids" | "all";
  /** How many days a trashed item is kept before `trashIds({ expired: true })` selects it; 30 when absent. */
  trashRetentionDays?: number | undefined;
  /** Whether `upload` removes EXIF, XMP, IPTC, comments and the like from JPEG, PNG, WebP and GIF files before storing them; `true` when absent. */
  stripImageMetadata?: boolean | undefined;
  /** What `upload` does, while `stripImageMetadata` is on, with an image whose metadata it cannot remove: `"reject"` refuses it with `UNSUPPORTED`, `"store"` stores it as sent; `"reject"` when absent. */
  unstrippableImages?: "reject" | "store" | undefined;
  /** The most pixels (width times height) an image sent to `upload` may have, read from its header; a larger one is refused with `VALIDATION` and `details.reason: "too-many-pixels"` before anything is stored. Not checked when absent, by `uploadWithId`, or for an image whose dimensions the header does not give (AVIF, HEIC, TIFF). */
  maxPixels?: number | undefined;
  /** Whether `replace` may put new bytes under an existing item's id and URL, and `media.serve` then answers originals with `no-cache` and an `ETag` instead of `immutable`; `false` when absent. */
  replaceOriginals?: boolean | undefined;
}

/** The ids a selection or purge acted on, and the ids it left alone with the reason. */
export interface TrashOutcome {
  ids: string[];
  skipped: Array<{ id: string; reason: TrashSkipReason }>;
}

/** An id a trash, restore or purge could not finish, with the message of the store that refused. */
export interface MoveFailure {
  id: string;
  message: string;
}

/** An id a purge did not delete; `reason` tells a delete that was tried from one that was not, independently of the message. */
export interface PurgeFailure extends MoveFailure {
  reason: PurgeFailureReason;
}

/** The outcome of a purge: `ids` holds the items that are deleted. */
export interface PurgeOutcome extends TrashOutcome {
  /** Ids whose delete was not finished, or not tried because the store refused another one; none of them is in `ids`, and a repeated purge finishes them. Absent when there is none. */
  failed?: PurgeFailure[];
}

/** Why `stripStored` could not clean an item or write its public copy: its bytes are `missing`, it cannot be read to its end or is not a cleanable format (`unreadable`), its bytes are not those its row records (`not-as-recorded`), the public copy could not be written (`copy-write`), or a store refused or the item changed meanwhile (`unknown`). */
export type StripFailureReason = "missing" | "unreadable" | "not-as-recorded" | "copy-write" | "unknown";

/** An item `stripStored` could not finish, with the message of the store and a `reason` that does not depend on its wording. */
export interface StripFailure extends MoveFailure {
  reason: StripFailureReason;
}

/** What went wrong for single ids of a trash or restore that moved others; a field is absent when nothing failed in that way. */
export interface MoveFailures {
  /** Ids in `ids` whose public copy could not be removed (trash) or written (restore); a repeated call finishes the copy. */
  copyFailed?: MoveFailure[];
  /** Ids whose move could not be made; each stays in the state it was in and is not in `ids`. */
  failed?: MoveFailure[];
}

/** The outcome of a trash or restore: `ids` holds every id that is in the target state afterwards, so a repeated call hands on the ids an earlier, failed call already moved; `unchanged` names those among them that were in that state before. A store failure for one id does not stop the others; it is named in `copyFailed` or `failed`, and the step answers an error only when no id reached the target state and one failed. */
export interface MoveOutcome extends TrashOutcome, MoveFailures {
  unchanged: string[];
  /** The `trashVersion` of each id in `ids` after the step (`0` for an item never moved), which lets a later step tell which of two overlapping moves came last. */
  trashVersions: Record<string, number>;
}

/** A restore also names every item that came back under another display name because its own was taken. */
export interface RestoreOutcome extends MoveOutcome {
  renamed: Array<{ id: string; from: string; to: string }>;
}

/** An item of the trash with the time it was trashed and the time its retention runs out; one that was deleted without the trash has its last change as `trashedAt`. */
export interface TrashedItem extends MediaItem {
  trashedAt: number;
  expiresAt: number;
  /** The delete of the item has begun and is not finished: its file may be gone, and `restore` skips it as `delete_started`. Absent for any other item. */
  deleteStarted?: true;
}

export interface TrashListOptions {
  limit?: number;
  offset?: number;
  q?: string;
  /** With `q`: also match the alt text, title and description in every stored language. */
  texts?: boolean;
  locale?: string;
}

export type SortField = (typeof SORTABLE)[number];

export type MediaKind = (typeof MEDIA_KINDS)[number];

export interface ListOptions extends FindOptions {
  folder?: string;
  recursive?: boolean;
  q?: string;
  /** With `q`: also match the alt text, title and description in every stored language, so the search no longer narrows to the name in the store. */
  texts?: boolean;
  sortBy?: SortField;
  direction?: "asc" | "desc";
  /** Keeps only items of this canonical kind: `image` and `video` match their content type's top-level type, `other` matches neither. */
  mediaKind?: MediaKind;
}

export interface Reconciliation {
  blobsWithoutRow: string[];
  rowsWithoutBlob: string[];
  /** Blobs under the prefix in the 5.x key layout that `media-default:id-key-layout` recorded; reported, never deleted. */
  legacyKeys: string[];
}

export interface PublicSync {
  written: number;
  removed: number;
  /** Items whose stored bytes are missing, and items the store refused while it took others. */
  missing: number;
}

/** What `stripStored` made of the stored originals it looked at. */
export interface StripStoredOutcome {
  /** The items whose stored bytes, row or public copy it rewrote; hand them to `events.emit`. */
  ids: string[];
  /** The items that carry no metadata that `stripImageMetadata` removes. */
  unchanged: string[];
  /** The items it could not clean, with the reason: the bytes are missing or cannot be read to their end, or a store refused. They stay as they were. */
  failed: StripFailure[];
  /** Items in `ids` whose public copy could not be written; `media.syncPublic` writes it. Absent when none. */
  copyFailed?: StripFailure[];
  counts: { scanned: number; changed: number; unchanged: number; failed: number };
  /** How many ready originals are still `pending` after this call, rows without a state of a cleanable type included; an original whose bytes are missing stays among them. */
  pending: number;
  /** The id to pass as `after` for the next page, or `null` when the walk reached the end of the library. */
  next: string | null;
}

/** `created` is false when the upload was idempotent: same folder, same filename, same bytes (as sent, or, while `stripImageMetadata` is on, as they would be stored), so `item` is the row that was already there. */
export interface Upload {
  item: MediaItem;
  created: boolean;
}

/** `replaced` is false when the bytes sent are the bytes the item already holds, so nothing was written. */
export interface Replacement {
  item: MediaItem;
  replaced: boolean;
}

export type UploadedFile = { filename: string; contentType: string; data: Uint8Array };

export interface PreparedUpload {
  file: UploadedFile;
  contentType: string;
  essence: string;
  folder: string;
  /** The name the file is stored and published under, the last segment of its key. */
  name: string;
  /** The name of the item: `name`, or for an item taken over the name that was sent, as a rename stores it. */
  filename: string;
  /** Whether `filename` lacks a part of the name that was sent. */
  shortened: boolean;
  location: string;
  stripped: StripResult;
  stripping: boolean;
  sanitized: boolean;
  data: Uint8Array;
  checksum: string;
  sent: string;
}

export interface Media extends MediaFiles, MediaView {
  /** Stores a file under the `canonicalMediaType` form of its declared type, refusing a type that is not exactly one media type. `svgSanitized` says an SVG's bytes passed `sanitize.svg`; `media.upload` sets it from {@link Media.sanitizesSvg}, never from the request. */
  upload(
    file: { filename: string; contentType: string; data: Uint8Array },
    folder?: string,
    provenance?: unknown,
    svgSanitized?: boolean,
  ): Promise<Result<Upload, MediaError>>;
  /** Writes the log line of a file `media.upload` left out of a request with several files: the answer names the refusal, the line also its cause and the fix. */
  logLeftOut(filename: string, error: MediaError, run: { runId: string; requestId?: string | undefined }): void;
  /** `upload` with the item id given, which must be a lower-case UUID, except that `maxPixels` is not checked and that the item takes `filename`, where it is given, as `update` stores it, while its URL keeps the form `upload` gives the file. The same id with the same folder, name and bytes is the item already there (`created: false`); the id taken otherwise is `CONFLICT` with `details.reason: "exists"`; the folder and name taken under another id stay `CONFLICT` on `location`; an upload under the id still under way is `TRANSIENT`. */
  uploadWithId(
    id: string,
    file: UploadedFile,
    folder?: string,
    provenance?: unknown,
    svgSanitized?: boolean,
    filename?: string,
  ): Promise<Result<Upload, MediaError>>;
  /** Puts the bytes of `file` under the ready item `id`, keeping its id, key, public URL, name, folder and texts, and records the new `size`, `checksum`, `width`, `height` and `updatedAt`; the public copy is written again. `null` for an id that is not a ready item. Only with `replaceOriginals`, `CONFLICT` (`details.reason: "replace-disabled"`) otherwise. The new file must be published as the same type as the stored one, else `UNSUPPORTED` with `details.reason: "type-mismatch"` and `details.expected`; the type, size, metadata and `maxPixels` checks are those of `upload`. The same bytes again change nothing (`replaced: false`). The earlier bytes are gone for good; the variants of an image are not touched, `images.refresh` renders them again. `provenance` describes the new file; omitted means unknown. */
  replace(
    id: string,
    file: UploadedFile,
    provenance?: unknown,
    svgSanitized?: boolean,
  ): Promise<Result<Replacement | null, MediaError>>;
  /** What `uploadWithId` would meet, without writing: `new`; `unchanged` for the same id and bytes, or with `reason: "same-file"` for the same folder, name and bytes under another item; `conflict` with `reason` `"exists"` (the id holds something else) or `"location"` (the name is taken by other bytes). */
  planImport(
    id: string,
    file: UploadedFile,
    folder?: string,
    provenance?: unknown,
    svgSanitized?: boolean,
    filename?: string,
  ): Promise<Result<ImportCheck, MediaError>>;
  get(id: string, locale?: string): Promise<Result<MediaItem | null, MediaError>>;
  /** A text query (`q`) or a `mediaKind: "other"` filter scans every ready item in scope, in batches, since neither can be expressed as a store filter; `image`/`video` and an unfiltered list filter and count at the store directly. */
  list(options?: ListOptions & { locale?: string }): Promise<Result<{ items: MediaItem[]; total: number }, MediaError>>;
  byIds(ids: string[], locale?: string): Promise<Result<MediaItem[], MediaError>>;
  folders(): Promise<Result<Array<{ folder: string; count: number }>, MediaError>>;
  /**
   * Changes an item that is not in the trash; `null` for any other id. The texts are those of `locale`.
   * `expectedUpdatedAt` is the `updatedAt` of the item as the caller read it: when another value is stored, the result is
   * `CONFLICT` with `details` `{ reason: "stale", updatedAt }`, and the item stays as it is. Without it the change is laid
   * over the stored item, so a change of another language or field made at the same time is kept.
   */
  update(
    id: string,
    patch: ItemPatch,
    locale?: string,
    options?: { expectedUpdatedAt?: number },
  ): Promise<Result<MediaItem | null, MediaError>>;
  /** Writes the texts of `locale` a transfer file holds for an item, with their origins, only where the item has none; a text the item holds otherwise stays and is named in `kept`, and a text the file leaves empty empties nothing. `null` as for `update`. */
  importTexts(
    id: string,
    texts: TextPatch & { textOrigin?: unknown },
    locale?: string,
  ): Promise<Result<ImportedTexts | null, MediaError>>;
  read(id: string): Promise<Result<{ item: MediaItem; data: Uint8Array } | null, MediaError>>;
  serveFile(id: string, name: string): Promise<Result<{ item: MediaItem; data: Uint8Array } | null, MediaError>>;
  remove(id: string): Promise<Result<void, MediaError>>;
  /** Like {@link Media.remove} for an item in the trash, or one whose delete stopped halfway; `CONFLICT` with `details.reason: "not-trashed"` for an item that is not in the trash, such as one restored meanwhile. */
  removeTrashed(id: string): Promise<Result<void, MediaError>>;
  exportTo(
    dir: string,
  ): Promise<Result<{ written: number; skipped: number; missing: number; conflicts: number }, MediaError>>;
  createFolder(path: string): Promise<Result<{ folder: string; count: number }, MediaError>>;
  renameFolder(from: string, to: string): Promise<Result<{ folder: string; moved: number } | null, MediaError>>;
  folderItems(path: string, recursive: boolean): Promise<Result<{ path: string; ids: string[] } | null, MediaError>>;
  removeFolder(path: string): Promise<Result<{ ok: true; removed: number; ids: string[] } | null, MediaError>>;
  /** Moves ready items to the trash: the library no longer shows them, their name is free and their public copy is removed, while media@1 still reads them as ready. */
  trash(ids: string[]): Promise<Result<MoveOutcome, MediaError>>;
  /** Trashes every ready item in a folder's subtree, deletes its failed and abandoned uploads, and drops the folder rows of that subtree; an upload still under way stays. Items of the subtree already in the trash are handed on in `ids` and named in `unchanged`, so a repeated call reaches them again even when the folder is gone. `null` for a path with neither a folder nor a trashed item. An item that could not be moved stays in the library and keeps the folder listed; it is named in `failed`, and one whose public copy stayed in `copyFailed`, as for `trash`. */
  trashFolder(
    path: string,
  ): Promise<
    Result<
      | ({ path: string; ids: string[]; unchanged: string[]; trashVersions: Record<string, number> } & MoveFailures)
      | null,
      MediaError
    >
  >;
  /** Brings trashed items back as they were, recreating their folder and public copy; a taken name becomes `<stem>-<n>.<ext>`, the key and public path never change. An item whose delete has begun stays in the trash and is skipped as `delete_started`. */
  restore(ids: string[]): Promise<Result<RestoreOutcome, MediaError>>;
  /** The trashed items and those whose delete has begun and is not finished, most recently trashed first. */
  listTrash(options?: TrashListOptions): Promise<Result<{ items: TrashedItem[]; total: number }, MediaError>>;
  /** The ids of every trashed item, or with `expired` only of those whose retention has run out, and in both cases of every item whose delete has begun and is not finished. */
  trashIds(options?: { expired?: boolean }): Promise<Result<string[], MediaError>>;
  /** Keeps the trashed ids among `ids`, and those whose purge stopped halfway, reporting every other id as not found or not trashed. */
  selectTrash(ids: string[]): Promise<Result<TrashOutcome, MediaError>>;
  /** Deletes trashed items for good, each as `remove` does, and finishes the delete of an item whose purge stopped halfway; any other id is left alone. It goes on past an item the store refuses, stops when the store refuses two in a row or can answer later, and answers the failure only when it deleted nothing, with `failed` and `skipped` of the outcome in its `details`. */
  purge(ids: string[]): Promise<Result<PurgeOutcome, MediaError>>;
  /** Removes the metadata of the ready JPEG, PNG, WebP and GIF originals that were stored with it, in pages of at most `limit` items (100 without it) after the id `after`: rewrites the blob and the public copy, and records the new `size` and `checksum` with the earlier checksum in `sourceChecksum`. An item without such metadata is left alone, one that cannot be cleaned is named in `failed`, and a failure for one item does not stop the others. `CONFLICT` while `stripImageMetadata` is off. */
  stripStored(options?: { limit?: number; after?: string }): Promise<Result<StripStoredOutcome, MediaError>>;
  /** How many ready originals still wait for `stripStored`, and which ones cannot be cleaned (a format that has no cleaning, or a file that cannot be read to its end); rows without a state are classified by their type. Both are `0` and empty while `stripImageMetadata` is off. */
  metadataStatus(): Promise<Result<MetadataStatus, MediaError>>;
  /** Compares the stored files with the items. With `delete` it deletes the files without an item, goes on past one the store refuses, and then fails with every such key in `details.keys`; it stops when the store refuses two in a row or can answer later. */
  reconcile(options?: { delete?: boolean }): Promise<Result<Reconciliation, MediaError>>;
  syncPublic(): Promise<Result<PublicSync, MediaError>>;
  toPublicItem(item: MediaItem): PublicMediaItem;
  publicCopyEnabled(): boolean;
  /** Whether `replaceOriginals` is on, so an original's bytes may change under its URL and `media.serve` revalidates them. */
  originalsReplaceable(): boolean;
  anonymousListAllowed(): boolean;
  /** The configured page limits of a list: `max` for `limit` and ids, `fallback` without `limit`. */
  listLimits(): { max: number; fallback: number };
  /**
   * Whether the run is at a `media.upload` step of a pipeline that runs `sanitize.svg` before it, with no
   * step in between that declares a write to `files`. Known from `attach()` and the run's step events, so
   * only for a run of the booted instance this was attached to: an unknown run id — a run outside a booted
   * kestrel, such as one through the `testing/runPipeline` helper, or any run before `attach()` — answers
   * `false`, and an SVG it uploads is stored and published as `.bin` with `application/octet-stream`.
   */
  sanitizesSvg(runId: string): boolean;
  attach(kestrel: Introspection): () => void;
}
