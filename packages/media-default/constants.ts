import type { Schema } from "@michaelthielemann/kestrel-contracts/persistence2";

export const COLLECTION = "media_items";

export const FOLDERS = "media_folders";

/** The 5.x blob keys `media-default:id-key-layout` found under the prefix; `media.reconcile` never deletes them. */
export const LEGACY_KEYS = "media_legacy_keys";

/** The schema of {@link COLLECTION} this release reads and writes. */
export const ITEMS_SCHEMA: Schema = {
  filename: "string", folder: "string", location: { type: "string", unique: true }, contentType: "string", size: "number", key: { type: "string", unique: true }, checksum: "string", sourceChecksum: "string", status: "string", createdAt: "number", updatedAt: "number",
  provenance: "json", width: "number", height: "number", alt: "json", title: "json", description: "json", svgSanitized: "boolean", trashedAt: "number", trashVersion: "number", textOrigin: "json", metadataState: "string", replaceClaim: "string", replaceUntil: "number",
};

/** The schema of {@link LEGACY_KEYS}: the old key, the item it belonged to (`null` for a blob no row named) and when it was recorded. */
export const LEGACY_KEYS_SCHEMA: Schema = { key: { type: "string", unique: true }, mediaId: "string", recordedAt: "number" };

/** The media types whose metadata `stripImageMetadata` removes. */
export const STRIPPABLE_TYPES: readonly string[] = ["image/jpeg", "image/png", "image/webp", "image/gif"];

/** The media types that carry metadata which cannot be removed. */
export const UNSTRIPPABLE_TYPES: readonly string[] = ["image/avif", "image/heic", "image/heif", "image/tiff", "image/jxl"];

export const TEXT_FIELDS = ["alt", "title", "description"] as const;

export const SORTABLE = ["createdAt", "filename", "size"] as const;

export const MEDIA_KINDS = ["image", "video", "other"] as const;

export const MEDIA_READ_TYPE = "media";

export const READY = { status: "ready" } as const;

export const REMOVING = "removing";

export const TRASHED = "trashed";

export const LIVE = { status: { in: ["uploading", "ready", "failed"] } } as const;

export const AVAILABLE = { status: { in: ["ready", TRASHED] } } as const;

export const DAY_MS = 86_400_000;

export const DEFAULT_TRASH_RETENTION_DAYS = 30;

export const MAX_SUFFIX = 1000;

/** How often a change of an item reads it again when another call changed it in between; each such round means that another change was stored. */
export const UPDATE_ATTEMPTS = 20;

export const SCAN_PAGE = 500;

export const MAX_SCAN_LIMIT = 500;

export const IDS_CHUNK = 200;

export const SVG = "image/svg+xml";

export const UPLOAD_STEP = "media.upload";

export const UPLOAD_STEPS = new Set([UPLOAD_STEP, "media.uploadWithId", "media.replace"]);

export const NAMING_STEPS = new Set([...UPLOAD_STEPS, "media.planImport"]);

export const SANITIZE_STEP = "sanitize.svg";

export const STRIP_STORED_PAGE = 100;

export const METADATA_FORMATS: Readonly<Record<string, string>> = { "image/avif": "an AVIF image", "image/heic": "a HEIC image", "image/heif": "a HEIF image", "image/tiff": "a TIFF image", "image/jxl": "a JPEG XL image" };

export const STORE_HINT = 'or set unstrippableImages to "store" to store such files as they are sent';

export const ORIGINAL_HINT = "put the file back under this key from a copy of the blob store";

export const PUBLIC_COPY_HINT = `${ORIGINAL_HINT}, then run media.syncPublic`;

export const PIXELS_HINT = "scale the picture down, or raise maxPixels";

export const ORIGINS = new Set<string>(["human", "ai", "mixed", "unknown"]);

export const MAX_TEXT_CHARS = 2000;

// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F]/;
