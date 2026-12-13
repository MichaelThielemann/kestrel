import { createHash, randomUUID } from "node:crypto";
import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, extname, relative, resolve as resolvePath, sep } from "node:path";
import type { Introspection, PipelineManifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { LoadedMediaFile, MediaFile, MediaFiles, MediaFilesError, MediaFilter } from "@michaelthielemann/kestrel-contracts/media";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { canonicalMediaType, mediaTypeAllowed, mediaTypeEssence, mediaTypeMatches, NEUTRAL_TYPE, sniffMediaType, verifiedMediaType } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Document, Filter, FindOptions, Persistence, Schema } from "@michaelthielemann/kestrel-contracts/persistence";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { noteRead } from "@michaelthielemann/kestrel/reads";
import { imageSize } from "./imageSize.ts";
import { searchMatches } from "./searchTexts.ts";
import { stripImageMetadata, type StripResult } from "./stripMetadata.ts";
import { nextTextOrigins, parseTextOriginPatch, textOriginsIn, type TextOrigin } from "./textOrigin.ts";
export { MAX_ORIGIN_CHARS, TEXT_ORIGIN_KINDS, type TextOrigin, type TextOriginKind } from "./textOrigin.ts";
export { suffixedName, safeName, nameFor, publishedFileOf, urlNameOf, canonicalIdOf, publicTreeOf, publicUrlOf } from "./names.ts";
import { suffixedName, safeName, nameFor, publishedFileOf, canonicalIdOf, isCanonicalKey, publicTreeOf, publicUrlOf, copyKeyOf } from "./names.ts";

export const COLLECTION = "media_items";
export const FOLDERS = "media_folders";
/** The 5.x blob keys `media-default:id-key-layout` found under the prefix; `media.reconcile` never deletes them. */
export const LEGACY_KEYS = "media_legacy_keys";

/** The schema of {@link COLLECTION} this release reads and writes. */
export const ITEMS_SCHEMA: Schema = {
  filename: "string", folder: "string", location: { type: "string", unique: true }, contentType: "string", size: "number", key: { type: "string", unique: true }, checksum: "string", sourceChecksum: "string", status: "string", createdAt: "number", updatedAt: "number",
  provenance: "json", width: "number", height: "number", alt: "json", title: "json", description: "json", svgSanitized: "boolean", trashedAt: "number", trashVersion: "number", textOrigin: "json", metadataState: "string",
};

/** The schema of {@link LEGACY_KEYS}: the old key, the item it belonged to (`null` for a blob no row named) and when it was recorded. */
export const LEGACY_KEYS_SCHEMA: Schema = { key: { type: "string", unique: true }, mediaId: "string", recordedAt: "number" };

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
}

/** `pending`: the original may still carry metadata and `media.stripStored` has not looked at it. `cleaned`: its metadata was removed. `clean`: it carried none. `uncleanable`: its format cannot be cleaned, or it cannot be read to its end. A row without a state counts as `pending` for a type in {@link STRIPPABLE_TYPES} and as `uncleanable` for one in {@link UNSTRIPPABLE_TYPES}. */
export type MetadataState = "pending" | "cleaned" | "clean" | "uncleanable";

/** The media types whose metadata `stripImageMetadata` removes. */
export const STRIPPABLE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp", "image/gif"];

/** The media types that carry metadata which cannot be removed. */
export const UNSTRIPPABLE_TYPES: readonly string[] = ["image/avif", "image/heic", "image/heif", "image/tiff", "image/jxl"];

/** The originals whose metadata is not yet dealt with: how many `media.stripStored` still has to look at, and the ones that cannot be cleaned. */
export interface MetadataStatus {
  pending: number;
  uncleanable: Array<{ id: string; filename: string; contentType: string }>;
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

export const TEXT_FIELDS = ["alt", "title", "description"] as const;
export type TextField = (typeof TEXT_FIELDS)[number];
/** The origin of each text field in one locale; `null` where none is recorded. */
export type TextOrigins = Record<TextField, TextOrigin | null>;

export interface TextPatch {
  alt?: string | null;
  title?: string | null;
  description?: string | null;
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
}

/** Why a trash, restore, selection or purge left an id alone. */
export type TrashSkipReason = "not_found" | "not_trashed";

/** The ids a selection or purge acted on, and the ids it left alone with the reason. */
export interface TrashOutcome {
  ids: string[];
  skipped: Array<{ id: string; reason: TrashSkipReason }>;
}

/** An id a trash or restore could not finish, with the message of the store that refused. */
export interface MoveFailure {
  id: string;
  message: string;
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

/** A trashed item with the time it was trashed and the time its retention runs out. */
export interface TrashedItem extends MediaItem {
  trashedAt: number;
  expiresAt: number;
}

export interface TrashListOptions {
  limit?: number;
  offset?: number;
  q?: string;
  /** With `q`: also match the alt text, title and description in every stored language. */
  texts?: boolean;
  locale?: string;
}

export const SORTABLE = ["createdAt", "filename", "size"] as const;
export type SortField = (typeof SORTABLE)[number];

export const MEDIA_KINDS = ["image", "video", "other"] as const;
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

/** Whether an item's content type belongs to `kind`, `image`/`video` matching that top-level type, `other` matching neither. */
export function matchesMediaKind(contentType: string, kind: MediaKind): boolean {
  if (kind === "other") return !mediaTypeMatches("image/*", contentType) && !mediaTypeMatches("video/*", contentType);
  return mediaTypeMatches(`${kind}/*`, contentType);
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
  missing: number;
}

/** What `stripStored` made of the stored originals it looked at. */
export interface StripStoredOutcome {
  /** The items whose stored bytes, row or public copy it rewrote; hand them to `events.emit`. */
  ids: string[];
  /** The items that carry no metadata that `stripImageMetadata` removes. */
  unchanged: string[];
  /** The items it could not clean, with the reason: the bytes are missing or cannot be read to their end, or a store refused. They stay as they were. */
  failed: MoveFailure[];
  /** Items in `ids` whose public copy could not be written; `media.syncPublic` writes it. Absent when none. */
  copyFailed?: MoveFailure[];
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

type UploadedFile = { filename: string; contentType: string; data: Uint8Array };

interface PreparedUpload {
  file: UploadedFile;
  contentType: string;
  essence: string;
  folder: string;
  name: string;
  location: string;
  stripped: StripResult;
  stripping: boolean;
  sanitized: boolean;
  data: Uint8Array;
  checksum: string;
  sent: string;
}

const MEDIA_READ_TYPE = "media";
const READY = { status: "ready" } as const;
const REMOVING = "removing";
const TRASHED = "trashed";
const LIVE = { status: { in: ["uploading", "ready", "failed"] } } as const;
const AVAILABLE = { status: { in: ["ready", TRASHED] } } as const;
const DAY_MS = 86_400_000;
const DEFAULT_TRASH_RETENTION_DAYS = 30;
const MAX_SUFFIX = 1000;
const SCAN_PAGE = 500;
const MAX_SCAN_LIMIT = 500;
const IDS_CHUNK = 200;

function isReady(row: Readonly<Record<string, unknown>>): boolean {
  return row.status === READY.status;
}

function isAvailable(row: Readonly<Record<string, unknown>>): boolean {
  return row.status === READY.status || row.status === TRASHED;
}

function isLive(row: Readonly<Record<string, unknown>>): boolean {
  return row.status !== REMOVING && row.status !== TRASHED;
}


function transientOnly(error: KestrelError): MediaFilesError {
  if (error.code !== "TRANSIENT") throw new Error(`media/default: unexpected store error ${error.code}: ${error.message}`);
  return failure("TRANSIENT", error.message, { cause: error });
}

function mediaFileOf(item: MediaItem): MediaFile {
  return {
    id: item.id,
    contentType: item.contentType,
    publishedType: publishedFileOf(item).contentType,
    size: item.size,
    width: item.width ?? null,
    height: item.height ?? null,
    folder: item.folder,
    filename: item.filename,
    createdAt: item.createdAt,
  };
}

function countableByStore(filter: MediaFilter): Filter | null {
  if ((filter.excludeTypes ?? []).length > 0) return null;
  const types = filter.types ?? ["*"];
  if (types.length !== 1) return null;
  const where: Filter = { ...AVAILABLE };
  if (filter.createdSince !== undefined) where.createdAt = { gte: filter.createdSince };
  const pattern = types[0]!;
  if (pattern.trim() === "*") return where;
  const essence = mediaTypeEssence(pattern);
  if (essence === null || /[%_]/.test(essence)) return null;
  const [type = "", subtype = ""] = essence.split("/");
  if (type === "*") return subtype === "*" ? where : null;
  if (subtype === "*") return { ...where, contentType: { like: `${type}/%` } };
  if (subtype.includes("*") || type === "text") return null;
  return { ...where, contentType: essence };
}

export interface Media extends MediaFiles {
  /** Stores a file under the `canonicalMediaType` form of its declared type, refusing a type that is not exactly one media type. `svgSanitized` says an SVG's bytes passed `sanitize.svg`; `media.upload` sets it from {@link Media.sanitizesSvg}, never from the request. */
  upload(file: { filename: string; contentType: string; data: Uint8Array }, folder?: string, provenance?: unknown, svgSanitized?: boolean): Promise<Result<Upload, MediaError>>;
  /** `upload` with the item id given, which must be a lower-case UUID. The same id with the same folder, name and bytes is the item already there (`created: false`); the id taken otherwise is `CONFLICT` with `details.reason: "exists"`; the folder and name taken under another id stay `CONFLICT` on `location`; an upload under the id still under way is `TRANSIENT`. */
  uploadWithId(id: string, file: UploadedFile, folder?: string, provenance?: unknown, svgSanitized?: boolean): Promise<Result<Upload, MediaError>>;
  /** What `uploadWithId` would meet, without writing: `new`; `unchanged` for the same id and bytes, or with `reason: "same-file"` for the same folder, name and bytes under another item; `conflict` with `reason` `"exists"` (the id holds something else) or `"location"` (the name is taken by other bytes). */
  planImport(id: string, file: UploadedFile, folder?: string, provenance?: unknown, svgSanitized?: boolean): Promise<Result<ImportCheck, MediaError>>;
  get(id: string, locale?: string): Promise<Result<MediaItem | null, MediaError>>;
  /** A text query (`q`) or a `mediaKind: "other"` filter scans every ready item in scope, in batches, since neither can be expressed as a store filter; `image`/`video` and an unfiltered list filter and count at the store directly. */
  list(options?: ListOptions & { locale?: string }): Promise<Result<{ items: MediaItem[]; total: number }, MediaError>>;
  byIds(ids: string[], locale?: string): Promise<Result<MediaItem[], MediaError>>;
  folders(): Promise<Result<Array<{ folder: string; count: number }>, MediaError>>;
  update(id: string, patch: { filename?: string; folder?: string; provenance?: unknown; textOrigin?: unknown } & TextPatch, locale?: string): Promise<Result<MediaItem | null, MediaError>>;
  read(id: string): Promise<Result<{ item: MediaItem; data: Uint8Array } | null, MediaError>>;
  serveFile(id: string, name: string): Promise<Result<{ item: MediaItem; data: Uint8Array } | null, MediaError>>;
  remove(id: string): Promise<Result<void, MediaError>>;
  exportTo(dir: string): Promise<Result<{ written: number; skipped: number; missing: number; conflicts: number }, MediaError>>;
  createFolder(path: string): Promise<Result<{ folder: string; count: number }, MediaError>>;
  renameFolder(from: string, to: string): Promise<Result<{ folder: string; moved: number } | null, MediaError>>;
  folderItems(path: string, recursive: boolean): Promise<Result<{ path: string; ids: string[] } | null, MediaError>>;
  removeFolder(path: string): Promise<Result<{ ok: true; removed: number; ids: string[] } | null, MediaError>>;
  /** Moves ready items to the trash: the library no longer shows them, their name is free and their public copy is removed, while media@1 still reads them as ready. */
  trash(ids: string[]): Promise<Result<MoveOutcome, MediaError>>;
  /** Trashes every ready item in a folder's subtree, deletes its failed and abandoned uploads, and drops the folder rows of that subtree; an upload still under way stays. Items of the subtree already in the trash are handed on in `ids` and named in `unchanged`, so a repeated call reaches them again even when the folder is gone. `null` for a path with neither a folder nor a trashed item. An item that could not be moved stays in the library and keeps the folder listed; it is named in `failed`, and one whose public copy stayed in `copyFailed`, as for `trash`. */
  trashFolder(path: string): Promise<Result<({ path: string; ids: string[]; unchanged: string[]; trashVersions: Record<string, number> } & MoveFailures) | null, MediaError>>;
  /** Brings trashed items back as they were, recreating their folder and public copy; a taken name becomes `<stem>-<n>.<ext>`, the key and public path never change. */
  restore(ids: string[]): Promise<Result<RestoreOutcome, MediaError>>;
  /** The trashed items, most recently trashed first. */
  listTrash(options?: TrashListOptions): Promise<Result<{ items: TrashedItem[]; total: number }, MediaError>>;
  /** The ids of every trashed item, or with `expired` only of those whose retention has run out. */
  trashIds(options?: { expired?: boolean }): Promise<Result<string[], MediaError>>;
  /** Keeps the trashed ids among `ids`, and those whose purge stopped halfway, reporting every other id as not found or not trashed. */
  selectTrash(ids: string[]): Promise<Result<TrashOutcome, MediaError>>;
  /** Deletes trashed items for good, each as `remove` does, and finishes the delete of an item whose purge stopped halfway; any other id is left alone. */
  purge(ids: string[]): Promise<Result<TrashOutcome, MediaError>>;
  /** Removes the metadata of the ready JPEG, PNG, WebP and GIF originals that were stored with it, in pages of at most `limit` items (100 without it) after the id `after`: rewrites the blob and the public copy, and records the new `size` and `checksum` with the earlier checksum in `sourceChecksum`. An item without such metadata is left alone, one that cannot be cleaned is named in `failed`, and a failure for one item does not stop the others. `CONFLICT` while `stripImageMetadata` is off. */
  stripStored(options?: { limit?: number; after?: string }): Promise<Result<StripStoredOutcome, MediaError>>;
  /** How many ready originals still wait for `stripStored`, and which ones cannot be cleaned (a format that has no cleaning, or a file that cannot be read to its end); rows without a state are classified by their type. Both are `0` and empty while `stripImageMetadata` is off. */
  metadataStatus(): Promise<Result<MetadataStatus, MediaError>>;
  reconcile(options?: { delete?: boolean }): Promise<Result<Reconciliation, MediaError>>;
  syncPublic(): Promise<Result<PublicSync, MediaError>>;
  toPublicItem(item: MediaItem): PublicMediaItem;
  publicCopyEnabled(): boolean;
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

export function sortItems(items: MediaItem[], sortBy: SortField | undefined, direction: "asc" | "desc" | undefined): MediaItem[] {
  const field = sortBy ?? "createdAt";
  const sign = (direction ?? (sortBy === undefined ? "desc" : "asc")) === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    const av = a[field];
    const bv = b[field];
    if (av < bv) return -sign;
    if (av > bv) return sign;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function keyFor(folder: string, filename: string): string {
  return folder === "" ? filename : `${folder}/${filename}`;
}

function parentsOf(folder: string): string[] {
  const parts = folder.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

const SVG = "image/svg+xml";
const UPLOAD_STEP = "media.upload";
const UPLOAD_STEPS = new Set([UPLOAD_STEP, "media.uploadWithId"]);
const NAMING_STEPS = new Set([...UPLOAD_STEPS, "media.planImport"]);
const SANITIZE_STEP = "sanitize.svg";

function isUploadStep(step: PipelineStepManifest): boolean {
  return step.module === "media/default" && UPLOAD_STEPS.has(step.name);
}

function isNamingStep(step: PipelineStepManifest): boolean {
  return step.module === "media/default" && NAMING_STEPS.has(step.name);
}

function writeRootOf(path: string): string {
  const dot = path.indexOf(".");
  const root = dot === -1 ? path : path.slice(0, dot);
  return root.endsWith("?") ? root.slice(0, -1) : root;
}

function writesFiles(step: PipelineStepManifest): boolean {
  return step.description.writes.some((path) => writeRootOf(path) === "files");
}

function unsanitisedUpload(pipeline: PipelineManifest, isStep: (step: PipelineStepManifest) => boolean = isUploadStep): string | null {
  const steps = pipeline.steps;
  for (const [at, step] of steps.entries()) {
    if (!isStep(step)) continue;
    let sanitizer = -1;
    for (const [index, earlier] of steps.slice(0, at).entries()) if (earlier.name === SANITIZE_STEP) sanitizer = index;
    if (sanitizer === -1) return `runs ${step.name} without ${SANITIZE_STEP} before it`;
    const writer = steps.slice(sanitizer + 1, at).find(writesFiles);
    if (writer !== undefined) return `runs ${writer.name} between ${SANITIZE_STEP} and ${step.name}, which writes the uploaded files again`;
  }
  return null;
}

const STRIP_STORED_PAGE = 100;

const METADATA_FORMATS: Readonly<Record<string, string>> = { "image/avif": "an AVIF image", "image/heic": "a HEIC image", "image/heif": "a HEIF image", "image/tiff": "a TIFF image", "image/jxl": "a JPEG XL image" };
const STORE_HINT = 'The operator can set unstrippableImages to "store" to store such files as they are sent.';

function unstrippableMessage(filename: string, stripped: StripResult, essence: string, data: Uint8Array): string | null {
  const name = safeName(filename);
  if (stripped.kind === "malformed") return `media/default: ${name} could not be read to its end, so its metadata, such as the place it was taken, cannot be removed and it was not stored – save or export it again as JPEG, PNG, WebP or GIF and upload that. ${STORE_HINT}`;
  if (stripped.kind !== "unsupported") return null;
  const format = METADATA_FORMATS[essence] ?? METADATA_FORMATS[sniffMediaType(data) ?? ""];
  return format === undefined ? null : `media/default: ${name} is ${format} and its metadata, such as the place it was taken, cannot be removed, so it was not stored – convert it to JPEG or PNG and upload that. ${STORE_HINT}`;
}

function metadataStateOf(stripping: boolean, stripped: StripResult, essence: string, data: Uint8Array): MetadataState | null {
  if (STRIPPABLE_TYPES.includes(essence)) {
    if (!stripping) return "pending";
    return stripped.kind === "stripped" ? "cleaned" : "uncleanable";
  }
  const format = METADATA_FORMATS[essence] ?? METADATA_FORMATS[sniffMediaType(data) ?? ""];
  return format === undefined ? null : "uncleanable";
}

const ORIGINS = new Set<string>(["human", "ai", "mixed", "unknown"]);

function isOrigin(value: string): value is Origin {
  return ORIGINS.has(value);
}

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function parseProvenance(value: unknown): Result<Provenance, MediaError> {
  if (value === undefined || value === null || value === "") return ok({ origin: "unknown" });
  const raw: unknown = typeof value === "string" ? (value.startsWith("{") ? parsedJson(value) : { origin: value }) : value;
  if (!isNonNullObject(raw)) return err(failure("VALIDATION", "media/default: provenance must be an object, its JSON or an origin string"));
  const p = raw;
  if (typeof p.origin !== "string" || !isOrigin(p.origin)) return err(failure("VALIDATION", "media/default: provenance.origin must be human, ai, mixed or unknown"));
  const out: Provenance = { origin: p.origin };
  if (typeof p.tool === "string" && p.tool !== "") out.tool = p.tool;
  if (typeof p.model === "string" && p.model !== "") out.model = p.model;
  if (typeof p.at === "number" && Number.isFinite(p.at)) out.at = p.at;
  return ok(out);
}

const MAX_TEXT_CHARS = 2000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F]/;

export function checkPlainText(field: string, value: string): Result<void, MediaError> {
  if (value.length > MAX_TEXT_CHARS || CONTROL_CHARS.test(value)) return err(failure("VALIDATION", `media/default: ${field} must be plain text (max ${MAX_TEXT_CHARS} chars)`));
  return ok();
}

export function safeFolder(folder: string): Result<string, MediaError> {
  const parts = folder.split("/").filter((p) => p !== "");
  if (parts.some((p) => p === "." || p === ".." || !/^[A-Za-z0-9._-]+$/.test(p))) return err(failure("VALIDATION", `media/default: invalid folder ${JSON.stringify(folder)}`));
  return ok(parts.join("/"));
}

function exportTargetPath(base: string, folder: string, filename: string, used: Set<string>): { path: string; conflict: boolean } {
  const ext = extname(filename);
  const stem = ext === "" ? filename : filename.slice(0, -ext.length);
  let candidate = filename;
  let attempt = 1;
  while (used.has(resolvePath(base, folder, candidate))) {
    attempt += 1;
    candidate = `${stem}-${attempt}${ext}`;
  }
  const path = resolvePath(base, folder, candidate);
  used.add(path);
  return { path, conflict: attempt > 1 };
}

export async function createMediaDefault(config: Config, blobs: Blobstore, db: Persistence, logger: Logger, now: () => number = Date.now): Promise<Media> {
  const items = await db.ensureCollection(COLLECTION, ITEMS_SCHEMA);
  if (isErr(items)) throw new Error(`media/default: cannot prepare collection "${COLLECTION}": ${items.error.message}`);
  const folders = await db.ensureCollection(FOLDERS, { path: "string", createdAt: "number" });
  if (isErr(folders)) throw new Error(`media/default: cannot prepare collection "${FOLDERS}": ${folders.error.message}`);
  const legacy = await db.ensureCollection(LEGACY_KEYS, LEGACY_KEYS_SCHEMA);
  if (isErr(legacy)) throw new Error(`media/default: cannot prepare collection "${LEGACY_KEYS}": ${legacy.error.message}`);
  const backfilled = await db.updateMany(COLLECTION, { status: { eq: null } }, { status: "ready" });
  if (isErr(backfilled)) throw new Error(`media/default: cannot backfill the status of "${COLLECTION}": ${backfilled.error.message}`);

  const idKey = (id: string, name: string): string => `${config.prefix}${id}/${name}`;
  const sanitizedRuns = new Set<string>();
  const copyKey = (id: string, name: string): string => copyKeyOf(config, id, name);
  const publishedTypeOf = (item: Pick<MediaItem, "id" | "key" | "contentType"> & { svgSanitized?: boolean | null }): string => {
    if (item.svgSanitized !== true && mediaTypeEssence(item.contentType) === SVG) logWarn(logger, `media/default: SVG ${item.id} did not pass sanitize.svg before it was stored, so its public copy is written as ${NEUTRAL_TYPE}`, { id: item.id });
    return publishedFileOf(item).contentType;
  };
  const locationTaken = async (location: string, exceptId?: string): Promise<Result<boolean, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null || row.value.id === exceptId) return ok(false);
    if (row.value.status !== REMOVING) return ok(true);
    const finished = await removeItem(row.value.id);
    return isErr(finished) ? finished : ok(false);
  };
  const locationConflict = (location: string): MediaError => failure("CONFLICT", `media/default: ${location} already exists`, { details: { collection: COLLECTION, field: "location" } });
  const assertFreeLocation = async (location: string, exceptId?: string): Promise<Result<void, MediaError>> => {
    const taken = await locationTaken(location, exceptId);
    if (isErr(taken)) return taken;
    return taken.value ? err(locationConflict(location)) : ok();
  };
  const existingFor = async (location: string, checksums: string[], sent: string): Promise<Result<MediaItem | null, MediaError>> => {
    const row = await db.findOne<Document>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null) return ok(null);
    const item = resolveWith(row.value, fallbackLocale);
    return isReady(item) && ((item.checksum !== null && checksums.includes(item.checksum)) || item.sourceChecksum === sent) ? ok(item) : err(locationConflict(location));
  };
  const releaseFailed = async (location: string): Promise<Result<void, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { location });
    if (isErr(row)) return row;
    if (row.value === null) return ok();
    const item = row.value;
    if (item.status === REMOVING) return removeItem(item.id);
    if (item.status === "uploading") {
      if (now() - item.updatedAt < config.uploadStaleAfterMs) return ok();
      const abandoned = await db.updateMany<MediaItem>(COLLECTION, { id: item.id, status: "uploading" }, { status: "failed", updatedAt: now() });
      if (isErr(abandoned)) return abandoned;
      if (abandoned.value === 0) return ok();
    } else if (item.status !== "failed") return ok();
    if (config.publicCopy !== undefined) {
      const droppedCopy = await blobs.remove(copyKey(item.id, publishedFileOf(item).name));
      if (isErr(droppedCopy)) return droppedCopy;
    }
    const droppedBlob = await blobs.remove(item.key);
    if (isErr(droppedBlob)) return droppedBlob;
    return db.deleteOne(COLLECTION, item.id);
  };
  const ensureFolder = async (path: string): Promise<Result<void, MediaError>> => {
    if (path === "") return ok();
    const existing = await db.findOne(FOLDERS, { path });
    if (isErr(existing)) return existing;
    if (existing.value !== null) return ok();
    const created = await db.createOne(FOLDERS, { path, createdAt: now() });
    return isErr(created) ? created : ok();
  };
  const eachRow = async <T extends Document>(collection: string, filter: Record<string, unknown>, fn: (item: T) => Promise<Result<void, MediaError>>): Promise<Result<number, MediaError>> => {
    let n = 0;
    const walked = await eachPage<T, MediaError>(db, collection, { filter, pageSize: 500 }, async (items) => {
      for (const item of items) {
        const applied = await fn(item);
        if (isErr(applied)) return applied;
        n += 1;
      }
      return ok(undefined);
    });
    return isErr(walked) ? walked : ok(n);
  };
  const eachItem = (filter: Record<string, unknown>, fn: (item: MediaItem) => Promise<Result<void, MediaError>>): Promise<Result<number, MediaError>> => eachRow<MediaItem>(COLLECTION, filter, fn);
  const unmarked = (types: readonly string[]): Filter => ({ ...READY, metadataState: { eq: null }, contentType: { in: [...types] } });
  const countPending = async (): Promise<Result<number, MediaError>> => {
    const marked = await db.count(COLLECTION, { ...READY, metadataState: "pending" });
    if (isErr(marked)) return marked;
    const unlooked = await db.count(COLLECTION, unmarked(STRIPPABLE_TYPES));
    return isErr(unlooked) ? unlooked : ok(marked.value + unlooked.value);
  };
  const eachInSubtree = async <T extends Document>(collection: string, field: string, path: string, fn: (item: T) => Promise<Result<void, MediaError>>): Promise<Result<number, MediaError>> => {
    const prefix = `${path}/`;
    let n = 0;
    for (let offset = 0; ; offset += 500) {
      const page = await db.findMany<T>(collection, { [field]: { gte: prefix } }, { sort: { [field]: "asc" }, limit: 500, offset });
      if (isErr(page)) return page;
      for (const item of page.value.items) {
        const value = (item as Record<string, unknown>)[field];
        if (typeof value !== "string" || !value.startsWith(prefix)) return ok(n);
        const applied = await fn(item);
        if (isErr(applied)) return applied;
        n += 1;
      }
      if (page.value.items.length < 500) break;
    }
    return ok(n);
  };
  const recursiveFolderItems = async (path: string): Promise<Result<MediaItem[], MediaError>> => {
    const boundary = `${path}0`;
    const descendant = `${path}/`;
    const out: MediaItem[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = await db.findMany<MediaItem>(COLLECTION, { folder: { gte: path }, ...READY }, { sort: { folder: "asc" }, limit: 500, offset });
      if (isErr(page)) return page;
      for (const item of page.value.items) {
        if (item.folder >= boundary) return ok(out);
        if (item.folder === path || item.folder.startsWith(descendant)) out.push(item);
      }
      if (page.value.items.length < 500) break;
    }
    return ok(out);
  };
  const scanAll = async (filter: Record<string, unknown>, sort: Record<string, "asc" | "desc">): Promise<Result<Document[], MediaError>> => {
    const out: Document[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = await db.findMany<Document>(COLLECTION, filter, { sort, limit: 500, offset });
      if (isErr(page)) return page;
      out.push(...page.value.items);
      if (page.value.items.length < 500) break;
    }
    return ok(out);
  };
  const subtreeItems = async (path: string): Promise<Result<MediaItem[], MediaError>> => {
    const out: MediaItem[] = [];
    const direct = await eachItem({ folder: path }, async (i) => {
      out.push(i);
      return ok();
    });
    if (isErr(direct)) return direct;
    const nested = await eachInSubtree<MediaItem>(COLLECTION, "folder", path, async (i) => {
      out.push(i);
      return ok();
    });
    if (isErr(nested)) return nested;
    return ok(out);
  };
  const folderExists = async (path: string): Promise<Result<boolean, MediaError>> => {
    const row = await db.findOne(FOLDERS, { path });
    if (isErr(row)) return row;
    if (row.value !== null) return ok(true);
    const direct = await db.count(COLLECTION, { folder: path, ...LIVE });
    if (isErr(direct)) return direct;
    if (direct.value > 0) return ok(true);
    let found = false;
    const nestedItems = await eachInSubtree<MediaItem>(COLLECTION, "folder", path, async (item) => {
      if (isLive(item)) found = true;
      return ok();
    });
    if (isErr(nestedItems)) return nestedItems;
    if (found) return ok(true);
    const nestedFolders = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", path, async () => {
      found = true;
      return ok();
    });
    if (isErr(nestedFolders)) return nestedFolders;
    return ok(found);
  };

  const fallbackLocale = config.defaultLocale ?? config.locales[0] ?? "";
  const localeKey = (locale: string | undefined): Result<string, MediaError> => {
    if (locale === undefined) return ok(fallbackLocale);
    if (config.locales.length > 0 && !config.locales.includes(locale)) return err(failure("VALIDATION", `media/default: unknown locale "${locale}"`));
    return ok(locale);
  };
  const resolveWith = (row: Record<string, unknown>, key: string): MediaItem => {
    const item: Record<string, unknown> = { ...row, provenance: row.provenance ?? { origin: "unknown" }, updatedAt: row.updatedAt ?? row.createdAt, width: row.width ?? null, height: row.height ?? null, checksum: row.checksum ?? null, sourceChecksum: row.sourceChecksum ?? null, svgSanitized: row.svgSanitized === true, trashedAt: row.trashedAt ?? null, trashVersion: row.trashVersion ?? null, textOrigin: textOriginsIn(row, TEXT_FIELDS, key) };
    for (const field of TEXT_FIELDS) {
      const texts = boundaryCast<Texts | null | undefined>(row[field], "host");
      item[field] = texts?.[key] ?? null;
    }
    return boundaryCast<MediaItem>(item, "host");
  };
  const rowIf = async (id: string, accept: (row: MediaItem) => boolean): Promise<Result<MediaItem | null, MediaError>> => {
    const row = await db.findOne<MediaItem>(COLLECTION, { id });
    if (isErr(row)) return row;
    return ok(row.value !== null && accept(row.value) ? row.value : null);
  };
  const readyRow = (id: string): Promise<Result<MediaItem | null, MediaError>> => rowIf(id, isReady);
  const availableRow = (id: string): Promise<Result<MediaItem | null, MediaError>> => rowIf(id, isAvailable);
  const withBytes = async <T extends MediaItem>(item: T, throwWhenLost: boolean): Promise<Result<{ item: T; data: Uint8Array } | null, MediaError>> => {
    const blob = await blobs.get(item.key);
    if (isErr(blob)) return blob;
    if (blob.value !== null) return ok({ item, data: blob.value });
    const again = await availableRow(item.id);
    if (isErr(again)) return again;
    if (again.value === null) return ok(null);
    if (throwWhenLost) throw new Error(`media/default: blob ${item.key} for ${item.id} is missing`);
    logger.error(`media/default: the stored bytes of ready item ${item.id} are missing`, { id: item.id, key: item.key });
    return ok(null);
  };
  const scanReady = async (filter: MediaFilter, after: string | null, limit: number): Promise<Result<{ items: MediaFile[]; next: string | null }, MediaError>> => {
    const types = filter.types ?? ["*"];
    const excluded = filter.excludeTypes ?? [];
    if (types.length === 0) return ok({ items: [], next: null });
    const base: Filter = filter.createdSince === undefined ? {} : { createdAt: { gte: filter.createdSince } };
    const items: MediaFile[] = [];
    let cursor = after;
    let pageSize = Math.min(SCAN_PAGE, limit);
    for (;;) {
      const page = await db.findMany<MediaItem>(COLLECTION, cursor === null ? base : { ...base, id: { gt: cursor } }, { sort: { id: "asc" }, limit: pageSize });
      if (isErr(page)) return page;
      for (const row of page.value.items) {
        if (!isAvailable(row) || !mediaTypeAllowed(types, excluded, row.contentType)) continue;
        items.push(mediaFileOf(row));
        if (items.length === limit) return ok({ items, next: row.id });
      }
      if (page.value.items.length < pageSize) return ok({ items, next: null });
      cursor = page.value.items[page.value.items.length - 1]!.id;
      pageSize = Math.min(SCAN_PAGE, pageSize * 2);
    }
  };

  const removeItem = async (id: string): Promise<Result<void, MediaError>> => {
    const found = await db.findOne<MediaItem>(COLLECTION, { id });
    if (isErr(found)) return found;
    if (found.value !== null) {
      const item = found.value;
      if (item.status !== REMOVING) {
        const ended = await db.updateMany(COLLECTION, { id }, { status: REMOVING });
        if (isErr(ended)) return ended;
      }
      if (config.publicCopy !== undefined) {
        const droppedCopy = await blobs.remove(copyKey(id, publishedFileOf(item).name));
        if (isErr(droppedCopy)) return droppedCopy;
      }
      const droppedBlob = await blobs.remove(item.key);
      if (isErr(droppedBlob)) return droppedBlob;
      const deleted = await db.deleteOne(COLLECTION, id);
      if (isErr(deleted)) return deleted;
    }
    if (config.publicCopy !== undefined) {
      const treePrefix = `${publicTreeOf(config)}${id}/`;
      const listedCopy = await blobs.list(treePrefix);
      if (isErr(listedCopy)) return listedCopy;
      for (const info of listedCopy.value) {
        if (info.key.slice(treePrefix.length).includes("/")) continue;
        const removed = await blobs.remove(info.key);
        if (isErr(removed)) return removed;
      }
    }
    const privatePrefix = `${config.prefix}${id}/`;
    const listedBlob = await blobs.list(privatePrefix);
    if (isErr(listedBlob)) return listedBlob;
    for (const info of listedBlob.value) {
      const removed = await blobs.remove(info.key);
      if (isErr(removed)) return removed;
    }
    return ok();
  };

  if (config.publicCopy !== undefined) {
    const tree = publicTreeOf(config);
    if (tree.startsWith(config.prefix) || config.prefix.startsWith(tree)) {
      throw new Error(`media/default: publicCopy tree "${tree}" and prefix "${config.prefix}" overlap – the public copies must not share a prefix with the stored files`);
    }
  }
  let layoutViolations = 0;
  let firstViolation: { id: string; key: string } | undefined;
  const layoutChecked = await eachItem({}, async (item) => {
    if (!isCanonicalKey(item.key, item.id, config.prefix)) {
      layoutViolations += 1;
      firstViolation ??= { id: item.id, key: item.key };
    }
    return ok();
  });
  if (isErr(layoutChecked)) throw new Error(`media/default: could not check the stored key layout: ${layoutChecked.error.message}`);
  if (layoutViolations > 0) {
    throw new Error(`media/default: ${layoutViolations} stored item(s) use a blob key other than "${config.prefix}<id>/<name>" (first: ${firstViolation!.id} at "${firstViolation!.key}") – this version reads no other layout; convert them with the storage migration media-default:id-key-layout: run \`kestrel upgrade migrate --db <file> --blobs-dir <dir>\` on a copy of the data, or let \`kestrel update\` run it`);
  }
  const interrupted: string[] = [];
  const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
  try {
    const listed = await eachItem({ status: REMOVING }, async (item) => {
      interrupted.push(item.id);
      return ok();
    });
    if (isErr(listed)) logger.error("media/default: could not list the interrupted deletes at start", { error: listed.error.message });
  } catch (cause) {
    logger.error("media/default: could not list the interrupted deletes at start", { error: causeText(cause) });
  }
  for (const id of interrupted) {
    try {
      const finished = await removeItem(id);
      if (isErr(finished)) logger.error("media/default: could not finish an interrupted delete at start", { id, error: finished.error.message });
    } catch (cause) {
      logger.error("media/default: could not finish an interrupted delete at start", { id, error: causeText(cause) });
    }
  }

  const retentionMs = (config.trashRetentionDays ?? DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS;
  const dropCopy = async (item: MediaItem): Promise<Result<void, MediaError>> => {
    if (config.publicCopy === undefined) return ok();
    return blobs.remove(copyKey(item.id, publishedFileOf(item).name));
  };
  const writeCopy = async (id: string): Promise<Result<void, MediaError>> => {
    if (config.publicCopy === undefined) return ok();
    const row = await readyRow(id);
    if (isErr(row) || row.value === null) return isErr(row) ? row : ok();
    const item = row.value;
    const original = await blobs.get(item.key);
    if (isErr(original)) return original;
    if (original.value === null) {
      logger.error(`media/default: blob ${item.key} for ${item.id} is missing, its public copy was not written`, { id: item.id, key: item.key });
      return ok();
    }
    const key = copyKey(item.id, publishedFileOf(item).name);
    const put = await blobs.put(key, original.value, { contentType: publishedTypeOf(item) });
    if (isErr(put)) return put;
    const still = await readyRow(id);
    if (isErr(still)) return still;
    return still.value === null ? blobs.remove(key) : ok();
  };
  const bringBackInto = async (read: MediaItem): Promise<Result<{ filename: string; version: number } | { changed: MediaItem } | null, MediaError>> => {
    const current = await db.findOne<MediaItem>(COLLECTION, { id: read.id });
    if (isErr(current)) return current;
    if (current.value?.status !== TRASHED) return ok(null);
    const item = current.value;
    const folderReady = await ensureFolder(item.folder);
    if (isErr(folderReady)) return folderReady;
    for (let attempt = 1; attempt <= MAX_SUFFIX; attempt += 1) {
      const filename = attempt === 1 ? item.filename : suffixedName(item.filename, attempt);
      const location = keyFor(item.folder, filename);
      const released = await releaseFailed(location);
      if (isErr(released)) return released;
      const taken = await locationTaken(location, item.id);
      if (isErr(taken)) return taken;
      if (taken.value) continue;
      const version = (item.trashVersion ?? 0) + 1;
      const restored = await db.updateMany<Document>(COLLECTION, { id: item.id, status: TRASHED, folder: item.folder, trashVersion: item.trashVersion }, { status: "ready", trashedAt: null, location, filename, updatedAt: now(), trashVersion: version });
      if (isErr(restored)) {
        if (restored.error.code === "CONFLICT") continue;
        return restored;
      }
      if (restored.value > 0) return ok({ filename, version });
      const again = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
      if (isErr(again)) return again;
      return ok(again.value?.status === TRASHED ? { changed: again.value } : null);
    }
    return err(locationConflict(keyFor(item.folder, item.filename)));
  };
  const bringBack = async (read: MediaItem): Promise<Result<{ filename: string; version: number } | null, MediaError>> => {
    let item = read;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const back = await bringBackInto(item);
      if (isErr(back)) return back;
      const outcome = back.value;
      if (outcome === null || !("changed" in outcome)) return ok(outcome);
      item = outcome.changed;
    }
    return err(failure("TRANSIENT", `media/default: ${read.id} kept changing while it was restored – restore it again`));
  };
  const trashOne = async (id: string): Promise<Result<{ item: MediaItem; version: number; unchanged: boolean } | null, MediaError>> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const found = await db.findOne<MediaItem>(COLLECTION, { id });
      if (isErr(found)) return found;
      const item = found.value;
      if (item === null || (!isReady(item) && item.status !== TRASHED)) return ok(null);
      if (item.status === TRASHED) return ok({ item, version: item.trashVersion ?? 0, unchanged: true });
      const at = now();
      const version = (item.trashVersion ?? 0) + 1;
      const moved = await db.updateMany<Document>(COLLECTION, { id, ...READY, trashVersion: item.trashVersion }, { status: TRASHED, trashedAt: at, location: null, updatedAt: at, trashVersion: version });
      if (isErr(moved)) return moved;
      if (moved.value > 0) return ok({ item, version, unchanged: false });
    }
    return err(failure("TRANSIENT", `media/default: ${id} kept changing while it was trashed – trash it again`));
  };

  const moveToFolder = async (read: MediaItem, folder: string): Promise<Result<void, MediaError>> => {
    let item: MediaItem | null = read;
    for (let attempt = 0; attempt < 3 && item !== null && item.status !== REMOVING; attempt += 1) {
      const moved: Result<number, MediaError> = item.status === TRASHED
        ? await db.updateMany<Document>(COLLECTION, { id: item.id, status: TRASHED }, { folder })
        : await db.updateMany<Document>(COLLECTION, { id: item.id, ...LIVE }, { folder, location: keyFor(folder, item.filename), updatedAt: now() });
      if (isErr(moved) || moved.value > 0) return isErr(moved) ? moved : ok();
      const again: Result<MediaItem | null, MediaError> = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
      if (isErr(again)) return again;
      item = again.value;
    }
    return ok();
  };
  const finishRemoving = async (items: readonly MediaItem[]): Promise<Result<MediaItem[], MediaError>> => {
    const present: MediaItem[] = [];
    for (const item of items) {
      if (item.status !== REMOVING) {
        present.push(item);
        continue;
      }
      const finished = await removeItem(item.id);
      if (isErr(finished)) return finished;
    }
    return ok(present);
  };

  const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
  const stripOne = async (item: MediaItem): Promise<Result<{ copyError: MediaError | null; changed: boolean }, MediaError>> => {
    const blob = await blobs.get(item.key);
    if (isErr(blob)) return blob;
    if (blob.value === null) return err(failure("NOT_FOUND", `media/default: the stored bytes of ${item.id} are missing`));
    const stripped = stripImageMetadata(blob.value);
    if (stripped.kind === "unsupported") return err(failure("UNSUPPORTED", `media/default: ${item.id} is not a JPEG, PNG, WebP or GIF file, so its metadata cannot be removed`));
    if (stripped.kind === "malformed") return err(failure("UNSUPPORTED", `media/default: ${item.id} could not be read to its end, so its metadata cannot be removed`));
    const current = sha256(blob.value);
    const cleaned = sha256(stripped.data);
    if (current === cleaned && item.checksum === cleaned && item.size === stripped.data.byteLength) {
      if (item.metadataState === "cleaned" || item.metadataState === "clean") return ok({ copyError: null, changed: false });
      const marked = await db.updateMany<Document>(COLLECTION, { id: item.id, ...READY, key: item.key }, { metadataState: "clean" });
      return isErr(marked) ? marked : ok({ copyError: null, changed: false });
    }
    if (current !== cleaned) {
      const rewritten = await blobs.put(item.key, stripped.data, { contentType: item.contentType });
      if (isErr(rewritten)) return rewritten;
    }
    const origin = item.sourceChecksum ?? item.checksum ?? current;
    const recorded = await db.updateMany<Document>(COLLECTION, { id: item.id, ...READY, key: item.key }, { size: stripped.data.byteLength, checksum: cleaned, sourceChecksum: origin === cleaned ? null : origin, updatedAt: now(), metadataState: "cleaned" });
    if (isErr(recorded)) return recorded;
    if (recorded.value === 0) return err(failure("CONFLICT", `media/default: ${item.id} changed while its metadata was removed – run it again`));
    const copied = await writeCopy(item.id);
    return ok({ copyError: isErr(copied) ? copied.error : null, changed: true });
  };

  const noteFailure = (outcome: MoveFailures, list: keyof MoveFailures, id: string, error: MediaError): void => {
    (outcome[list] ??= []).push({ id, message: error.message });
    logger.error(`media/default: ${list === "failed" ? "could not move" : "could not update the public copy of"} ${id}: ${error.message}`, { id, error: error.message });
  };

  const prepareUpload = (file: UploadedFile, folder: string, svgSanitized: boolean): Result<PreparedUpload, MediaError> => {
    const verified = verifiedMediaType(file.contentType, file.data);
    const contentType = canonicalMediaType(verified);
    const essence = contentType === null ? null : mediaTypeEssence(contentType);
    if (contentType === null || essence === null || !mediaTypeAllowed(config.allowedTypes, config.deniedTypes, essence)) {
      const declared = verified === file.contentType ? "" : ` (declared as ${JSON.stringify(file.contentType)})`;
      return err(failure("UNSUPPORTED", `media/default: type ${JSON.stringify(verified)}${declared} is not allowed`));
    }
    if (file.data.byteLength > config.maxBytes) return err(failure("PAYLOAD_TOO_LARGE", `media/default: file exceeds ${config.maxBytes} bytes`));
    const folderPath = safeFolder(folder);
    if (isErr(folderPath)) return folderPath;
    const sanitized = svgSanitized && essence === SVG;
    const name = nameFor(file.filename, contentType, sanitized);
    const stripped = stripImageMetadata(file.data);
    const stripping = config.stripImageMetadata !== false;
    const data = stripping && stripped.kind === "stripped" ? stripped.data : file.data;
    const checksum = createHash("sha256").update(data).digest("hex");
    const sent = data === file.data ? checksum : createHash("sha256").update(file.data).digest("hex");
    return ok({ file, contentType, essence, folder: folderPath.value, name, location: keyFor(folderPath.value, name), stripped, stripping, sanitized, data, checksum, sent });
  };
  const sameBytes = (item: MediaItem, prepared: PreparedUpload): boolean => (item.checksum !== null && [prepared.checksum, prepared.sent].includes(item.checksum)) || item.sourceChecksum === prepared.sent;
  const stillUploading = (item: MediaItem): boolean => item.status === "uploading" && now() - item.updatedAt < config.uploadStaleAfterMs;
  const uploadUnderWay = (id: string): MediaError => failure("TRANSIENT", `media/default: ${id} is still being uploaded – try again`);
  const idTaken = (id: string): MediaError => failure("CONFLICT", `media/default: ${id} already exists`, { details: { collection: COLLECTION, reason: "exists" } });

  const storeUpload = async (prepared: PreparedUpload, provenance: unknown, givenId: string | undefined): Promise<Result<Upload, MediaError>> => {
    const { file, contentType, essence, name, location, stripped, stripping, sanitized, data, checksum, sent } = prepared;
    const released = await releaseFailed(location);
    if (isErr(released)) return released;
    if (stripping && stripped.kind === "malformed") logWarn(logger, `media/default: could not remove the metadata from ${name}, it is stored as uploaded`, { name });
    if (givenId !== undefined) {
      const byId = await db.findOne<Document>(COLLECTION, { id: givenId });
      if (isErr(byId)) return byId;
      if (byId.value !== null) {
        const item = resolveWith(byId.value, fallbackLocale);
        if (stillUploading(item)) return err(uploadUnderWay(givenId));
        return isReady(item) && item.location === location && sameBytes(item, prepared) ? ok({ item, created: false }) : err(idTaken(givenId));
      }
    }
    const existing = await existingFor(location, [checksum, sent], sent);
    if (isErr(existing)) return existing;
    if (existing.value !== null) return givenId === undefined ? ok({ item: existing.value, created: false }) : err(locationConflict(location));
    if (stripping && config.unstrippableImages !== "store") {
      const refusal = unstrippableMessage(file.filename, stripped, essence, file.data);
      if (refusal !== null) return err(failure("UNSUPPORTED", refusal));
    }
    const parsedProvenance = parseProvenance(provenance);
    if (isErr(parsedProvenance)) return parsedProvenance;
    const size = essence.startsWith("image/") ? imageSize(data) : null;
    const id = givenId ?? randomUUID();
    const key = idKey(id, name);
    const at = now();
    const folderReady = await ensureFolder(prepared.folder);
    if (isErr(folderReady)) return folderReady;
    const metadataState = metadataStateOf(stripping, stripped, essence, file.data);
    const created = await db.createOne<Document>(COLLECTION, {
      id, filename: name, folder: prepared.folder, location, contentType, size: data.byteLength, key,
      checksum, sourceChecksum: sent === checksum ? null : sent, status: "uploading", createdAt: at, updatedAt: at,
      provenance: parsedProvenance.value, width: size?.width ?? null, height: size?.height ?? null, alt: {}, title: {}, description: {}, textOrigin: {}, svgSanitized: sanitized, metadataState,
    });
    if (isErr(created)) return created.error.code !== "CONFLICT" ? created : givenId !== undefined && created.error.details?.field !== "location" ? err(idTaken(givenId)) : err(locationConflict(location));
    const stored = await blobs.put(key, data, { contentType });
    if (isErr(stored)) {
      const marked = await db.updateOne(COLLECTION, id, { status: "failed", updatedAt: now() });
      if (isErr(marked)) logger.error(`media/default: could not mark ${id} as failed`, { id, key, error: marked.error.message });
      return stored;
    }
    if (config.publicCopy !== undefined) {
      const copied = await blobs.put(copyKey(id, name), data, { contentType: publishedTypeOf({ id, key, contentType, svgSanitized: sanitized }) });
      if (isErr(copied)) {
        const removedBlob = await blobs.remove(key);
        if (isErr(removedBlob)) logger.error(`media/default: could not delete blob ${key} after a failed public copy`, { id, key, error: removedBlob.error.message });
        const marked = await db.updateOne(COLLECTION, id, { status: "failed", updatedAt: now() });
        if (isErr(marked)) logger.error(`media/default: could not mark ${id} as failed`, { id, key, error: marked.error.message });
        return copied;
      }
    }
    const readyAt = now();
    const ready = await db.updateMany<Document>(COLLECTION, { id, status: "uploading" }, { status: "ready", updatedAt: readyAt });
    if (isErr(ready)) return ready;
    if (ready.value === 0) {
      if (config.publicCopy !== undefined) {
        const droppedCopy = await blobs.remove(copyKey(id, name));
        if (isErr(droppedCopy)) logger.error(`media/default: could not delete the copy of abandoned upload ${id}`, { id, key, error: droppedCopy.error.message });
      }
      const droppedBlob = await blobs.remove(key);
      if (isErr(droppedBlob)) logger.error(`media/default: could not delete blob ${key} of abandoned upload ${id}`, { id, key, error: droppedBlob.error.message });
      return err(failure("TRANSIENT", `media/default: the upload of ${name} took longer than uploadStaleAfterMs and was abandoned – upload it again`));
    }
    return ok({ item: resolveWith({ ...created.value, status: "ready", updatedAt: readyAt }, fallbackLocale), created: true });
  };

  const api: Media = {
    upload: async (file, folder = "", provenance, svgSanitized = false) => {
      const prepared = prepareUpload(file, folder, svgSanitized);
      return isErr(prepared) ? prepared : storeUpload(prepared.value, provenance, undefined);
    },
    async uploadWithId(id, file, folder = "", provenance, svgSanitized = false) {
      if (!isGeneratedId(id)) return err(failure("VALIDATION", "media/default: an item id taken from outside must be a lower-case UUID"));
      const prepared = prepareUpload(file, folder, svgSanitized);
      return isErr(prepared) ? prepared : storeUpload(prepared.value, provenance, id);
    },
    async planImport(id, file, folder = "", provenance, svgSanitized = false) {
      if (!isGeneratedId(id)) return err(failure("VALIDATION", "media/default: an item id taken from outside must be a lower-case UUID"));
      const prepared = prepareUpload(file, folder, svgSanitized);
      if (isErr(prepared)) return prepared;
      const parsedProvenance = parseProvenance(provenance);
      if (isErr(parsedProvenance)) return parsedProvenance;
      const byId = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(byId)) return byId;
      if (byId.value !== null) {
        const item = resolveWith(byId.value, fallbackLocale);
        if (stillUploading(item)) return err(uploadUnderWay(id));
        return ok(isReady(item) && item.location === prepared.value.location && sameBytes(item, prepared.value) ? { status: "unchanged", existingId: id } : { status: "conflict", existingId: id, reason: "exists" });
      }
      const atLocation = await db.findOne<Document>(COLLECTION, { location: prepared.value.location });
      if (isErr(atLocation)) return atLocation;
      if (atLocation.value === null) return ok({ status: "new" });
      const item = resolveWith(atLocation.value, fallbackLocale);
      if (!isReady(item)) return ok({ status: "new" });
      return ok(sameBytes(item, prepared.value) ? { status: "unchanged", existingId: item.id, reason: "same-file" } : { status: "conflict", existingId: item.id, reason: "location" });
    },
    async get(id, locale) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      if (row.value === null) return ok(null);
      const key = localeKey(locale);
      if (isErr(key)) return key;
      return ok(isReady(row.value) ? resolveWith(row.value, key.value) : null);
    },
    async list(options = {}) {
      noteRead({ kind: "type", type: MEDIA_READ_TYPE });
      const { folder, recursive, q, texts, sortBy, direction, locale, mediaKind, ...find } = options;
      const key = localeKey(locale);
      if (isErr(key)) return key;
      const query = q?.trim() || undefined;
      const matchesKind = (contentType: unknown): boolean => mediaKind === undefined || (typeof contentType === "string" && matchesMediaKind(contentType, mediaKind));
      if (folder !== undefined && recursive === true) {
        const prefix = safeFolder(folder);
        if (isErr(prefix)) return prefix;
        if (prefix.value !== "") {
          const found = await recursiveFolderItems(prefix.value);
          if (isErr(found)) return found;
          const matched = found.value.filter((i) => (query === undefined || searchMatches(i, query, texts === true)) && matchesKind(i.contentType));
          const sorted = sortItems(matched, sortBy, direction);
          const offset = find.offset ?? 0;
          const sliced = find.limit === undefined ? sorted.slice(offset) : sorted.slice(offset, offset + find.limit);
          return ok({ items: sliced.map((i) => resolveWith(i, key.value)), total: sorted.length });
        }
      }
      const filter: Record<string, unknown> = { ...READY };
      if (folder !== undefined) {
        const clean = safeFolder(folder);
        if (isErr(clean)) return clean;
        filter.folder = clean.value;
      }
      if (mediaKind === "image" || mediaKind === "video") filter.contentType = { like: `${mediaKind}/%` };
      const sort: Record<string, "asc" | "desc"> = { [sortBy ?? "createdAt"]: direction ?? (sortBy === undefined ? "desc" : "asc") };
      if (query !== undefined || mediaKind === "other") {
        if (query !== undefined && texts !== true) filter.filename = { like: `%${query}%` };
        const scanned = await scanAll(filter, sort);
        if (isErr(scanned)) return scanned;
        const candidates = scanned.value.filter((i) => (query === undefined || searchMatches(i, query, texts === true)) && matchesKind(i.contentType));
        const offset = find.offset ?? 0;
        const sliced = find.limit === undefined ? candidates.slice(offset) : candidates.slice(offset, offset + find.limit);
        return ok({ items: sliced.map((i) => resolveWith(i, key.value)), total: candidates.length });
      }
      const page = await db.findMany<Document>(COLLECTION, filter, { sort, ...find });
      if (isErr(page)) return page;
      return ok({ items: page.value.items.map((i) => resolveWith(i, key.value)), total: page.value.total });
    },
    async byIds(ids, locale) {
      for (const id of ids) noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      if (ids.length === 0) return ok([]);
      const key = localeKey(locale);
      if (isErr(key)) return key;
      const page = await db.findMany<Document>(COLLECTION, { id: { in: ids }, ...READY }, { limit: ids.length });
      if (isErr(page)) return page;
      const byId = new Map(page.value.items.map((i) => [i.id, resolveWith(i, key.value)]));
      return ok(ids.map((id) => byId.get(id)).filter((i): i is MediaItem => i !== undefined));
    },
    async folders() {
      const counts = new Map<string, number>();
      for (let offset = 0; ; offset += 500) {
        const page = await db.findMany<MediaItem>(COLLECTION, {}, { sort: { folder: "asc" }, limit: 500, offset });
        if (isErr(page)) return page;
        for (const item of page.value.items) if (isLive(item)) counts.set(item.folder, (counts.get(item.folder) ?? 0) + 1);
        if (page.value.items.length < 500) break;
      }
      for (let offset = 0; ; offset += 500) {
        const page = await db.findMany<{ id: string; path: string }>(FOLDERS, {}, { sort: { path: "asc" }, limit: 500, offset });
        if (isErr(page)) return page;
        for (const row of page.value.items) if (!counts.has(row.path)) counts.set(row.path, 0);
        if (page.value.items.length < 500) break;
      }
      for (const folder of [...counts.keys()]) {
        for (const parent of parentsOf(folder)) if (!counts.has(parent)) counts.set(parent, 0);
      }
      counts.delete("");
      return ok([...counts].map(([folder, count]) => ({ folder, count })).sort((a, b) => a.folder.localeCompare(b.folder)));
    },
    async update(id, patch, locale) {
      const found = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(found)) return found;
      const existing = found.value;
      if (existing === null) return ok(null);
      if (existing.status === REMOVING) {
        const finished = await removeItem(id);
        return isErr(finished) ? finished : ok(null);
      }
      if (existing.status === TRASHED) return ok(null);
      const key = localeKey(locale);
      if (isErr(key)) return key;
      const fields: Record<string, unknown> = { updatedAt: now() };
      if (patch.filename !== undefined) fields.filename = safeName(patch.filename);
      if (patch.folder !== undefined) {
        const clean = safeFolder(patch.folder);
        if (isErr(clean)) return clean;
        fields.folder = clean.value;
      }
      if (patch.provenance !== undefined) {
        const parsed = parseProvenance(patch.provenance);
        if (isErr(parsed)) return parsed;
        fields.provenance = parsed.value;
      }
      for (const field of TEXT_FIELDS) {
        const value = patch[field];
        if (value === undefined) continue;
        if (value !== null && typeof value !== "string") return err(failure("VALIDATION", `media/default: ${field} must be a string or null`));
        if (typeof value === "string") {
          const plain = checkPlainText(field, value);
          if (isErr(plain)) return plain;
        }
        const texts: Texts = { ...(boundaryCast<Texts | null | undefined>(existing[field], "host") ?? {}) };
        if (value === null || value === "") delete texts[key.value];
        else texts[key.value] = value;
        fields[field] = texts;
      }
      const origins = parseTextOriginPatch(patch.textOrigin, TEXT_FIELDS, Object.fromEntries(TEXT_FIELDS.map((field) => [field, patch[field]])));
      if (isErr(origins)) return origins;
      const changed = Object.fromEntries(TEXT_FIELDS.flatMap((field) => { const value = patch[field]; return value === undefined ? [] : [[field, value]]; }));
      if (Object.keys(changed).length > 0) fields.textOrigin = nextTextOrigins(existing.textOrigin, key.value, changed, origins.value);
      if (patch.filename !== undefined || patch.folder !== undefined) {
        const nextFolder = boundaryCast<string | undefined>(fields.folder, "host") ?? boundaryCast<string>(existing.folder, "host");
        const nextName = boundaryCast<string | undefined>(fields.filename, "host") ?? boundaryCast<string>(existing.filename, "host");
        const nextLocation = keyFor(nextFolder, nextName);
        if (nextLocation !== existing.location) {
          const free = await assertFreeLocation(nextLocation, id);
          if (isErr(free)) return free;
          const folderReady = await ensureFolder(nextFolder);
          if (isErr(folderReady)) return folderReady;
          fields.location = nextLocation;
        }
      }
      const written = await db.updateMany<Document>(COLLECTION, { id, ...LIVE }, fields);
      if (isErr(written)) return written;
      if (written.value === 0) return ok(null);
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      return ok(row.value === null ? null : resolveWith(row.value, key.value));
    },
    async read(id) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      if (row.value === null || !isReady(row.value)) return ok(null);
      return withBytes(resolveWith(row.value, fallbackLocale), true);
    },
    async serveFile(id, name) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await db.findOne<Document>(COLLECTION, { id });
      if (isErr(row)) return row;
      if (row.value === null || !isReady(row.value)) return ok(null);
      const item = resolveWith(row.value, fallbackLocale);
      if (publishedFileOf(item).name !== name) return ok(null);
      return withBytes(item, true);
    },
    async file(id) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await availableRow(id);
      if (isErr(row)) return err(transientOnly(row.error));
      return ok(row.value === null ? null : mediaFileOf(row.value));
    },
    async files(ids) {
      const unique = [...new Set(ids)];
      for (const id of unique) noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const byId = new Map<string, MediaFile>();
      for (let i = 0; i < unique.length; i += IDS_CHUNK) {
        const chunk = unique.slice(i, i + IDS_CHUNK);
        const page = await db.findMany<MediaItem>(COLLECTION, { id: { in: chunk }, ...AVAILABLE }, { limit: chunk.length });
        if (isErr(page)) return err(transientOnly(page.error));
        for (const row of page.value.items) byId.set(row.id, mediaFileOf(row));
      }
      return ok(unique.flatMap((id) => byId.get(id) ?? []));
    },
    async load(id) {
      noteRead({ kind: "document", type: MEDIA_READ_TYPE, id });
      const row = await availableRow(id);
      if (isErr(row)) return err(transientOnly(row.error));
      if (row.value === null) return ok(null);
      const loaded = await withBytes(row.value, false);
      if (isErr(loaded)) return err(transientOnly(loaded.error));
      if (loaded.value === null) return ok(null);
      const answer: LoadedMediaFile = { file: mediaFileOf(loaded.value.item), data: loaded.value.data };
      return ok(answer);
    },
    async scan(filter, options) {
      const { limit } = options;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT) throw new Error(`media/default: scan limit must be an integer from 1 to ${MAX_SCAN_LIMIT}, got ${limit}`);
      noteRead({ kind: "type", type: MEDIA_READ_TYPE });
      const scanned = await scanReady(filter, options.after ?? null, limit);
      return isErr(scanned) ? err(transientOnly(scanned.error)) : scanned;
    },
    async count(filter) {
      noteRead({ kind: "type", type: MEDIA_READ_TYPE });
      const where = countableByStore(filter);
      if (where !== null) {
        const counted = await db.count(COLLECTION, where);
        return isErr(counted) ? err(transientOnly(counted.error)) : counted;
      }
      let total = 0;
      let after: string | null = null;
      for (;;) {
        const page = await scanReady(filter, after, SCAN_PAGE);
        if (isErr(page)) return err(transientOnly(page.error));
        total += page.value.items.length;
        if (page.value.next === null) return ok(total);
        after = page.value.next;
      }
    },
    remove: removeItem,
    async createFolder(path) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return err(failure("VALIDATION", "media/default: folder path must not be empty"));
      const created = await ensureFolder(clean.value);
      if (isErr(created)) return created;
      const count = await db.count(COLLECTION, { folder: clean.value, ...LIVE });
      if (isErr(count)) return count;
      return ok({ folder: clean.value, count: count.value });
    },
    async renameFolder(from, to) {
      const source = safeFolder(from);
      if (isErr(source)) return source;
      const target = safeFolder(to);
      if (isErr(target)) return target;
      if (source.value === "" || target.value === "") return err(failure("VALIDATION", "media/default: folder path must not be empty"));
      const sourceExists = await folderExists(source.value);
      if (isErr(sourceExists)) return sourceExists;
      if (!sourceExists.value) return ok(null);
      if (target.value === source.value || target.value.startsWith(`${source.value}/`)) return err(failure("CONFLICT", `media/default: cannot move ${source.value} into itself`));
      const targetExists = await folderExists(target.value);
      if (isErr(targetExists)) return targetExists;
      if (targetExists.value) return err(failure("CONFLICT", `media/default: folder ${target.value} already exists`));
      const inSubtree = await subtreeItems(source.value);
      if (isErr(inSubtree)) return inSubtree;
      const found = await finishRemoving(inSubtree.value);
      if (isErr(found)) return found;
      const retarget = (folder: string): string => target.value + folder.slice(source.value.length);
      const live = found.value.filter(isLive);
      for (const item of live) {
        const free = await assertFreeLocation(keyFor(retarget(item.folder), item.filename), item.id);
        if (isErr(free)) return free;
      }
      for (const item of found.value) {
        const moved = await moveToFolder(item, retarget(item.folder));
        if (isErr(moved)) return moved;
      }
      const page = await db.findMany<{ id: string; path: string }>(FOLDERS, { path: source.value }, { limit: 1 });
      if (isErr(page)) return page;
      const rows = [...page.value.items];
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", source.value, async (row) => {
        rows.push(row);
        return ok();
      });
      if (isErr(nested)) return nested;
      for (const row of rows) {
        const renamed = await db.updateOne(FOLDERS, row.id, { path: retarget(row.path) });
        if (isErr(renamed)) return renamed;
      }
      const folderReady = await ensureFolder(target.value);
      if (isErr(folderReady)) return folderReady;
      return ok({ folder: target.value, moved: live.length });
    },
    async folderItems(path, recursive) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return ok(null);
      const exists = await folderExists(clean.value);
      if (isErr(exists)) return exists;
      if (!exists.value) return ok(null);
      const inSubtree = await subtreeItems(clean.value);
      if (isErr(inSubtree)) return inSubtree;
      const found = inSubtree.value.filter(isLive);
      let subfolders = 0;
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async () => {
        subfolders += 1;
        return ok();
      });
      if (isErr(nested)) return nested;
      if (!recursive && (found.length > 0 || subfolders > 0)) return err(failure("CONFLICT", `media/default: folder ${clean.value} is not empty`));
      return ok({ path: clean.value, ids: found.map((i) => i.id) });
    },
    async removeFolder(path) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return ok(null);
      const exists = await folderExists(clean.value);
      if (isErr(exists)) return exists;
      if (!exists.value) return ok(null);
      const found = await subtreeItems(clean.value);
      if (isErr(found)) return found;
      const ids: string[] = [];
      for (const item of found.value) {
        if (item.status === TRASHED) continue;
        const removed = await removeItem(item.id);
        if (isErr(removed)) return removed;
        ids.push(item.id);
      }
      const subfolderIds: string[] = [];
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async (row) => {
        subfolderIds.push(row.id);
        return ok();
      });
      if (isErr(nested)) return nested;
      const removedFolder = await db.deleteMany(FOLDERS, { path: clean.value });
      if (isErr(removedFolder)) return removedFolder;
      if (subfolderIds.length > 0) {
        const removedSubfolders = await db.deleteMany(FOLDERS, { id: { in: subfolderIds } });
        if (isErr(removedSubfolders)) return removedSubfolders;
      }
      return ok({ ok: true, removed: ids.length, ids });
    },
    async trash(ids) {
      const outcome: MoveOutcome = { ids: [], unchanged: [], skipped: [], trashVersions: {} };
      let firstError: MediaError | null = null;
      for (const id of new Set(ids)) {
        const moved = await trashOne(id);
        if (isErr(moved)) {
          firstError ??= moved.error;
          noteFailure(outcome, "failed", id, moved.error);
          continue;
        }
        if (moved.value === null) {
          outcome.skipped.push({ id, reason: "not_found" });
          continue;
        }
        if (moved.value.unchanged) outcome.unchanged.push(id);
        outcome.ids.push(id);
        outcome.trashVersions[id] = moved.value.version;
        const dropped = await dropCopy(moved.value.item);
        if (isErr(dropped)) {
          noteFailure(outcome, "copyFailed", id, dropped.error);
          continue;
        }
        const restoredMeanwhile = await writeCopy(id);
        if (isErr(restoredMeanwhile)) noteFailure(outcome, "copyFailed", id, restoredMeanwhile.error);
      }
      return outcome.ids.length === 0 && firstError !== null ? err(firstError) : ok(outcome);
    },
    async trashFolder(path) {
      const clean = safeFolder(path);
      if (isErr(clean)) return clean;
      if (clean.value === "") return ok(null);
      const exists = await folderExists(clean.value);
      if (isErr(exists)) return exists;
      const inSubtree = await subtreeItems(clean.value);
      if (isErr(inSubtree)) return inSubtree;
      const movable = inSubtree.value.filter((item) => isReady(item) || item.status === TRASHED).map((item) => item.id);
      if (!exists.value && movable.length === 0) return ok(null);
      const trashed = await api.trash(movable);
      if (isErr(trashed)) return trashed;
      for (const item of inSubtree.value) {
        if (isReady(item) || !isLive(item) || item.location === null) continue;
        const released = await releaseFailed(item.location);
        if (isErr(released)) return released;
      }
      const { copyFailed, failed } = trashed.value;
      const outcome = { path: clean.value, ids: trashed.value.ids, unchanged: trashed.value.unchanged, trashVersions: trashed.value.trashVersions, ...(copyFailed === undefined ? {} : { copyFailed }), ...(failed === undefined ? {} : { failed }) };
      if (failed !== undefined) return ok(outcome);
      const removed = await db.deleteMany(FOLDERS, { path: clean.value });
      if (isErr(removed)) return removed;
      const subfolderIds: string[] = [];
      const nested = await eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", clean.value, async (row) => {
        subfolderIds.push(row.id);
        return ok();
      });
      if (isErr(nested)) return nested;
      if (subfolderIds.length > 0) {
        const removedSubfolders = await db.deleteMany(FOLDERS, { id: { in: subfolderIds } });
        if (isErr(removedSubfolders)) return removedSubfolders;
      }
      return ok(outcome);
    },
    async restore(ids) {
      const outcome: RestoreOutcome = { ids: [], unchanged: [], skipped: [], renamed: [], trashVersions: {} };
      let firstError: MediaError | null = null;
      const failed = (id: string, error: MediaError): void => {
        firstError ??= error;
        noteFailure(outcome, "failed", id, error);
      };
      for (const id of new Set(ids)) {
        const found = await db.findOne<MediaItem>(COLLECTION, { id });
        if (isErr(found)) {
          failed(id, found.error);
          continue;
        }
        const item = found.value;
        if (item === null || (!isReady(item) && item.status !== TRASHED)) {
          outcome.skipped.push({ id, reason: "not_found" });
          continue;
        }
        let version = item.trashVersion ?? 0;
        if (item.status === TRASHED) {
          const back = await bringBack(item);
          if (isErr(back)) {
            failed(id, back.error);
            continue;
          }
          if (back.value === null) {
            const again = await db.findOne<MediaItem>(COLLECTION, { id });
            if (isErr(again)) {
              failed(id, again.error);
              continue;
            }
            if (again.value === null || !isReady(again.value)) {
              outcome.skipped.push({ id, reason: "not_found" });
              continue;
            }
            outcome.unchanged.push(id);
            version = again.value.trashVersion ?? 0;
          } else {
            version = back.value.version;
            if (back.value.filename !== item.filename) outcome.renamed.push({ id, from: item.filename, to: back.value.filename });
          }
        } else outcome.unchanged.push(id);
        outcome.ids.push(id);
        outcome.trashVersions[id] = version;
        const copied = await writeCopy(id);
        if (isErr(copied)) noteFailure(outcome, "copyFailed", id, copied.error);
      }
      return outcome.ids.length === 0 && firstError !== null ? err(firstError) : ok(outcome);
    },
    async listTrash(options = {}) {
      const key = localeKey(options.locale);
      if (isErr(key)) return key;
      const filter: Record<string, unknown> = { status: TRASHED };
      const query = options.q?.trim() || undefined;
      if (query !== undefined && options.texts !== true) filter.filename = { like: `%${query}%` };
      const sort: Record<string, "asc" | "desc"> = { trashedAt: "desc", id: "asc" };
      const scanned = await scanAll(filter, sort);
      if (isErr(scanned)) return scanned;
      const matched = scanned.value.filter((row) => query === undefined || searchMatches(row, query, options.texts === true));
      const offset = options.offset ?? 0;
      const sliced = options.limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + options.limit);
      const items = sliced.map((row): TrashedItem => {
        const item = resolveWith(row, key.value);
        const trashedAt = item.trashedAt ?? item.updatedAt;
        return { ...item, trashedAt, expiresAt: trashedAt + retentionMs };
      });
      return ok({ items, total: matched.length });
    },
    async trashIds(options = {}) {
      const filter: Record<string, unknown> = { status: TRASHED };
      if (options.expired === true) filter.trashedAt = { lte: now() - retentionMs };
      const ids: string[] = [];
      const walked = await eachItem(filter, async (item) => {
        ids.push(item.id);
        return ok();
      });
      return isErr(walked) ? walked : ok(ids);
    },
    async selectTrash(ids) {
      const outcome: TrashOutcome = { ids: [], skipped: [] };
      for (const id of new Set(ids)) {
        const found = await db.findOne<MediaItem>(COLLECTION, { id });
        if (isErr(found)) return found;
        if (found.value?.status === TRASHED || found.value?.status === REMOVING) outcome.ids.push(id);
        else outcome.skipped.push({ id, reason: found.value !== null && isReady(found.value) ? "not_trashed" : "not_found" });
      }
      return ok(outcome);
    },
    async purge(ids) {
      const outcome: TrashOutcome = { ids: [], skipped: [] };
      for (const id of new Set(ids)) {
        const ended = await db.updateMany(COLLECTION, { id, status: TRASHED }, { status: REMOVING });
        if (isErr(ended)) return ended;
        if (ended.value === 0) {
          const found = await db.findOne<MediaItem>(COLLECTION, { id });
          if (isErr(found)) return found;
          if (found.value?.status !== REMOVING) {
            outcome.skipped.push({ id, reason: found.value !== null && isReady(found.value) ? "not_trashed" : "not_found" });
            continue;
          }
        }
        const removed = await removeItem(id);
        if (isErr(removed)) return removed;
        outcome.ids.push(id);
      }
      return ok(outcome);
    },
    async stripStored(options = {}) {
      if (config.stripImageMetadata === false) return err(failure("CONFLICT", "media/default: stripImageMetadata is off, so media.stripStored has nothing to apply – set it to true first"));
      const outcome: StripStoredOutcome = { ids: [], unchanged: [], failed: [], counts: { scanned: 0, changed: 0, unchanged: 0, failed: 0 }, pending: 0, next: null };
      let cursor = options.after ?? null;
      let remaining = options.limit ?? STRIP_STORED_PAGE;
      while (remaining > 0) {
        const size = Math.min(SCAN_PAGE, remaining);
        const where: Filter = { ...READY, contentType: { in: [...STRIPPABLE_TYPES] } };
        if (cursor !== null) where.id = { gt: cursor };
        const page = await db.findMany<Document>(COLLECTION, where, { sort: { id: "asc" }, limit: size });
        if (isErr(page)) return page;
        for (const row of page.value.items) {
          const item = resolveWith(row, fallbackLocale);
          cursor = item.id;
          outcome.counts.scanned += 1;
          const stripped = await stripOne(item);
          if (isErr(stripped)) {
            if (stripped.error.code === "UNSUPPORTED") {
              const marked = await db.updateMany<Document>(COLLECTION, { id: item.id, ...READY, key: item.key }, { metadataState: "uncleanable" });
              if (isErr(marked)) return marked;
            }
            outcome.failed.push({ id: item.id, message: stripped.error.message });
            outcome.counts.failed += 1;
            logWarn(logger, `media/default: could not remove the metadata of ${item.id}: ${stripped.error.message}`, { id: item.id });
          } else if (stripped.value.changed) {
            outcome.ids.push(item.id);
            outcome.counts.changed += 1;
            if (stripped.value.copyError !== null) {
              (outcome.copyFailed ??= []).push({ id: item.id, message: stripped.value.copyError.message });
              logger.error(`media/default: could not write the public copy of ${item.id} after its metadata was removed: ${stripped.value.copyError.message}`, { id: item.id });
            }
          } else {
            outcome.unchanged.push(item.id);
            outcome.counts.unchanged += 1;
          }
        }
        remaining -= page.value.items.length;
        if (page.value.items.length < size) break;
        if (remaining === 0) outcome.next = cursor;
      }
      const left = await countPending();
      if (isErr(left)) return left;
      outcome.pending = left.value;
      return ok(outcome);
    },
    async metadataStatus() {
      if (config.stripImageMetadata === false) return ok({ pending: 0, uncleanable: [] });
      const pending = await countPending();
      if (isErr(pending)) return pending;
      const uncleanable: MetadataStatus["uncleanable"] = [];
      const collect = async (item: MediaItem): Promise<Result<void, MediaError>> => {
        uncleanable.push({ id: item.id, filename: item.filename, contentType: item.contentType });
        return ok();
      };
      for (const filter of [{ ...READY, metadataState: "uncleanable" }, unmarked(UNSTRIPPABLE_TYPES)]) {
        const walked = await eachItem(filter, collect);
        if (isErr(walked)) return walked;
      }
      return ok({ pending: pending.value, uncleanable });
    },
    async reconcile(options = {}) {
      const storedIds = new Set<string>();
      const rowsWithoutBlob: string[] = [];
      const recorded = new Set<string>();
      const legacyWalked = await eachRow<Document>(LEGACY_KEYS, {}, async (row) => {
        if (typeof row.key === "string") recorded.add(row.key);
        return ok();
      });
      if (isErr(legacyWalked)) return legacyWalked;
      const listed = await blobs.list(config.prefix);
      if (isErr(listed)) return listed;
      const present = new Map<string, string>();
      const legacyKeys: string[] = [];
      for (const info of listed.value) {
        if (recorded.has(info.key)) {
          legacyKeys.push(info.key);
          continue;
        }
        const id = canonicalIdOf(info.key, config.prefix);
        if (id !== null) present.set(info.key, id);
      }
      const walked = await eachItem({}, async (item) => {
        storedIds.add(item.id);
        if (!present.has(item.key)) rowsWithoutBlob.push(item.key);
        return ok();
      });
      if (isErr(walked)) return walked;
      const blobsWithoutRow = [...present].filter(([, id]) => !storedIds.has(id)).map(([key]) => key).sort();
      if (options.delete === true) {
        for (const key of blobsWithoutRow) {
          const dropped = await blobs.remove(key);
          if (isErr(dropped)) return dropped;
        }
      }
      if (blobsWithoutRow.length > 0 || rowsWithoutBlob.length > 0) {
        logger.info("media/default: blobstore and media_items disagree", { blobsWithoutRow: blobsWithoutRow.length, rowsWithoutBlob: rowsWithoutBlob.length, deleted: options.delete === true ? blobsWithoutRow.length : 0 });
      }
      return ok({ blobsWithoutRow, rowsWithoutBlob: rowsWithoutBlob.sort(), legacyKeys: legacyKeys.sort() });
    },
    async syncPublic() {
      if (config.publicCopy === undefined) return ok({ written: 0, removed: 0, missing: 0 });
      const tree = publicTreeOf(config);
      const listed = await blobs.list(tree);
      if (isErr(listed)) return listed;
      const depth1 = new Map<string, { id: string; size: number }>();
      for (const info of listed.value) {
        const rest = info.key.slice(tree.length);
        const slash = rest.indexOf("/");
        if (slash === -1) continue;
        if (rest.slice(slash + 1).includes("/")) continue;
        depth1.set(info.key, { id: rest.slice(0, slash), size: info.size });
      }
      let written = 0;
      let removed = 0;
      let missing = 0;
      const protect = new Set<string>();
      const expected = new Set<string>();
      const removeCopyIfListed = async (key: string): Promise<Result<void, MediaError>> => {
        if (depth1.delete(key)) removed += 1;
        return blobs.remove(key);
      };
      const processed = await eachItem({}, async (visited) => {
        let item = visited;
        let status = item.status;
        if (status === "uploading") {
          if (now() - item.updatedAt < config.uploadStaleAfterMs) {
            protect.add(item.id);
            return ok();
          }
          const marked = await db.updateMany<MediaItem>(COLLECTION, { id: item.id, status: "uploading" }, { status: "failed", updatedAt: now() });
          if (isErr(marked)) return marked;
          if (marked.value === 1) status = "failed";
          else {
            const current = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
            if (isErr(current)) return current;
            if (current.value === null) return ok();
            item = current.value;
            status = item.status;
          }
        }
        if (status === "removing") {
          const finished = await removeItem(item.id);
          if (isErr(finished)) return finished;
          if (depth1.delete(copyKey(item.id, publishedFileOf(item).name))) removed += 1;
          return ok();
        }
        if (status === "failed") {
          const droppedCopy = await removeCopyIfListed(copyKey(item.id, publishedFileOf(item).name));
          if (isErr(droppedCopy)) return droppedCopy;
          const droppedBlob = await blobs.remove(item.key);
          if (isErr(droppedBlob)) return droppedBlob;
          return ok();
        }
        if (!isReady({ status })) return ok();
        const key = copyKey(item.id, publishedFileOf(item).name);
        expected.add(key);
        const entry = depth1.get(key);
        if (entry !== undefined && entry.size === item.size) return ok();
        const original = await blobs.get(item.key);
        if (isErr(original)) return original;
        if (original.value === null) {
          const still = await readyRow(item.id);
          if (isErr(still)) return still;
          if (still.value === null) {
            expected.delete(key);
            return ok();
          }
          missing += 1;
          logger.error(`media/default: blob ${item.key} for ${item.id} is missing, its public copy was not written`, { id: item.id, key: item.key });
          return ok();
        }
        const put = await blobs.put(key, original.value, { contentType: publishedTypeOf(item) });
        if (isErr(put)) return put;
        const reread = await db.findOne<MediaItem>(COLLECTION, { id: item.id });
        if (isErr(reread)) return reread;
        if (reread.value === null || !isReady(reread.value)) {
          const undone = await blobs.remove(key);
          if (isErr(undone)) return undone;
          expected.delete(key);
          return ok();
        }
        written += 1;
        return ok();
      });
      if (isErr(processed)) return processed;
      for (const [key, entry] of depth1) {
        if (protect.has(entry.id) || expected.has(key)) continue;
        const current = await readyRow(entry.id);
        if (isErr(current)) return current;
        if (current.value !== null && copyKey(entry.id, publishedFileOf(current.value).name) === key) continue;
        const dropped = await blobs.remove(key);
        if (isErr(dropped)) return dropped;
        const after = await readyRow(entry.id);
        if (isErr(after)) return after;
        if (after.value !== null && copyKey(entry.id, publishedFileOf(after.value).name) === key) {
          const rewritten = await writeCopy(entry.id);
          if (isErr(rewritten)) return rewritten;
          continue;
        }
        removed += 1;
      }
      return ok({ written, removed, missing });
    },
    toPublicItem(item) {
      return {
        id: item.id,
        path: publicUrlOf(config, item.id, publishedFileOf(item).name),
        filename: item.filename,
        folder: item.folder,
        contentType: item.contentType,
        size: item.size,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        provenance: item.provenance,
        width: item.width,
        height: item.height,
        alt: item.alt,
        title: item.title,
        description: item.description,
        textOrigin: item.textOrigin,
      };
    },
    publicCopyEnabled() {
      return config.publicCopy !== undefined;
    },
    anonymousListAllowed() {
      return config.anonymousList === "all";
    },
    listLimits() {
      const max = config.maxLimit ?? 200;
      return { max, fallback: config.defaultLimit ?? max };
    },
    sanitizesSvg(runId) {
      return sanitizedRuns.has(runId);
    },
    attach(kestrel) {
      const pipelines = kestrel.describe().pipelines;
      const runs = (name: string): boolean => pipelines.some((p) => p.steps.some((s) => s.module === "media/default" && s.name === name));
      const uploading = pipelines.filter((p) => p.steps.some(isUploadStep));
      const sanitizing = new Set(pipelines.filter((p) => p.steps.some(isNamingStep) && unsanitisedUpload(p, isNamingStep) === null).map((p) => p.name));
      if (config.publicCopy === undefined) {
        const offender = pipelines.find((p) => p.steps.some((s) => s.module === "media/default" && s.name === "media.syncPublic"));
        if (offender) throw new Error(`media/default: pipeline "${offender.name}" runs media.syncPublic, but publicCopy is not set`);
      } else {
        if (!runs("media.serve")) {
          throw new Error(`media/default: publicCopy is set, but no pipeline runs media.serve – the public URL ${config.publicPath}/<id>/<name> must also resolve on this origin`);
        }
        if (mediaTypeAllowed(config.allowedTypes, config.deniedTypes, SVG)) {
          for (const pipeline of uploading) {
            const gap = unsanitisedUpload(pipeline);
            if (gap !== null) throw new Error(`media/default: publicCopy is set and SVG uploads are allowed, but pipeline "${pipeline.name}" ${gap} – an unsanitised SVG would be published; run sanitize.svg before media.upload or deny image/svg+xml`);
          }
        }
      }
      return kestrel.observe({
        stepStart(event) {
          if (NAMING_STEPS.has(event.step) && sanitizing.has(event.pipeline)) sanitizedRuns.add(event.runId);
        },
        stepEnd(event) {
          if (NAMING_STEPS.has(event.step)) sanitizedRuns.delete(event.runId);
        },
      });
    },
    async exportTo(dir) {
      const base = resolvePath(dir);
      const used = new Set<string>();
      let written = 0;
      let skipped = 0;
      let missing = 0;
      let conflicts = 0;
      for (let offset = 0; ; offset += 500) {
        const page = await db.findMany<MediaItem>(COLLECTION, { ...READY }, { sort: { createdAt: "asc", id: "asc" }, limit: 500, offset });
        if (isErr(page)) return page;
        for (const item of page.value.items) {
          const { path: target, conflict } = exportTargetPath(base, item.folder, item.filename, used);
          if (conflict) conflicts += 1;
          const rel = relative(base, target);
          if (rel.startsWith(`..${sep}`) || rel === ".." || rel === "") throw new Error(`media/default: export target ${target} escapes ${base}`);
          const existing = await stat(target).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (existing && existing.size === item.size && existing.mtimeMs >= item.updatedAt) {
            skipped += 1;
            continue;
          }
          const blob = await blobs.get(item.key);
          if (isErr(blob)) return blob;
          if (blob.value === null) {
            missing += 1;
            continue;
          }
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, blob.value);
          const updated = new Date(item.updatedAt);
          await utimes(target, updated, updated);
          written += 1;
        }
        if (page.value.items.length < 500) break;
      }
      return ok({ written, skipped, missing, conflicts });
    },
  };

  return api;
}
