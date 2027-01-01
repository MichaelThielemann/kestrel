import { LENGTH_LIMITS, textOfAtMost } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { MAX_ORIGIN_CHARS, TEXT_ORIGIN_KINDS } from "./impl.ts";

export const PROVENANCE = {
  type: "object",
  properties: {
    origin: { type: "string", enum: ["human", "ai", "mixed", "unknown"] },
    tool: { type: "string" },
    model: { type: "string" },
    at: { type: "number" },
  },
  required: ["origin"],
  description:
    "who made the file; anything but human is flagged on download (X-Content-Provenance); an upload without provenance is recorded as unknown",
};
export const PROVENANCE_INPUT = {
  ...PROVENANCE,
  properties: {
    ...PROVENANCE.properties,
    tool: textOfAtMost(LENGTH_LIMITS.aiTool),
    model: textOfAtMost(LENGTH_LIMITS.aiTool),
  },
};
export const FOLDER_INPUT = textOfAtMost(LENGTH_LIMITS.mediaFolder);
const TOO_LONG_DETAILS = "(`details.reason` `too-long`, with `field` and `limit`)";
/** What a write that names a folder is refused for. */
export const FOLDER_TOO_LONG = `a new folder of more than ${LENGTH_LIMITS.mediaFolder} characters ${TOO_LONG_DETAILS}`;
/** What a write that names an AI tool is refused for. */
export const AI_TOOL_TOO_LONG = `an AI tool or model of more than ${LENGTH_LIMITS.aiTool} characters ${TOO_LONG_DETAILS}`;
/** What an upload is refused for; the name of its file is shortened. */
export const UPLOAD_TOO_LONG = `a new folder of more than ${LENGTH_LIMITS.mediaFolder} characters or an AI tool or model of more than ${LENGTH_LIMITS.aiTool} ${TOO_LONG_DETAILS}`;
/** What a write that names a folder, a file and an AI tool is refused for. */
export const TOO_LONG = `a new folder of more than ${LENGTH_LIMITS.mediaFolder} characters, a file name of more than ${LENGTH_LIMITS.fileName} or an AI tool or model of more than ${LENGTH_LIMITS.aiTool} ${TOO_LONG_DETAILS}`;
export const TEXT_ORIGIN = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: [...TEXT_ORIGIN_KINDS],
      description: "ai: generated and taken over unchanged; mixed: generated, then edited",
    },
    tool: { type: "string", minLength: 1, maxLength: MAX_ORIGIN_CHARS },
    model: { type: "string", minLength: 1, maxLength: MAX_ORIGIN_CHARS },
  },
  required: ["kind", "tool", "model"],
  additionalProperties: false,
};
export const NULLABLE_TEXT_ORIGIN = { oneOf: [TEXT_ORIGIN, { type: "null" }] };
export const TEXT_ORIGINS = {
  type: "object",
  properties: { alt: NULLABLE_TEXT_ORIGIN, title: NULLABLE_TEXT_ORIGIN, description: NULLABLE_TEXT_ORIGIN },
  required: ["alt", "title", "description"],
  additionalProperties: false,
  description:
    "the origin of each text in the answer's locale; null for a text without a recorded origin. Separate from provenance, which describes the file",
};
export const TEXT_ORIGIN_INPUT = {
  type: "object",
  properties: { alt: NULLABLE_TEXT_ORIGIN, title: NULLABLE_TEXT_ORIGIN, description: NULLABLE_TEXT_ORIGIN },
  additionalProperties: false,
  description:
    "the origin of a text sent in the same change, for locale; a text changed without one loses its stored origin",
};
const TEXT_INPUT = { ...textOfAtMost(LENGTH_LIMITS.mediaText), type: ["string", "null"] };
export const TEXTS_INPUT = {
  locale: { type: "string" },
  alt: TEXT_INPUT,
  title: TEXT_INPUT,
  description: TEXT_INPUT,
  textOrigin: TEXT_ORIGIN_INPUT,
};
export const KEPT_FIELD =
  "a field its caller must not change (`details.reason` `kept-field`, named in `details.fields`)";
export const TEXTS_REFUSED = `text (texts are plain text, max ${LENGTH_LIMITS.mediaText} chars) or text origin (kind ai or mixed, tool and model of 1 to ${MAX_ORIGIN_CHARS} characters, only for a text sent in the same change)`;
export const MEDIA_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    path: {
      type: "string",
      description:
        "the file's one public URL, <publicPath>/<id>/<name>; the name is fixed at upload, so renaming or moving the item never changes it",
    },
    filename: { type: "string" },
    folder: { type: "string" },
    contentType: { type: "string" },
    size: { type: "number" },
    createdAt: { type: "number" },
    updatedAt: { type: "number" },
    provenance: PROVENANCE,
    width: { type: ["number", "null"] },
    height: { type: ["number", "null"] },
    alt: { type: ["string", "null"] },
    title: { type: ["string", "null"] },
    description: { type: ["string", "null"] },
    textOrigin: TEXT_ORIGINS,
  },
  required: [
    "id",
    "path",
    "filename",
    "folder",
    "contentType",
    "size",
    "createdAt",
    "updatedAt",
    "provenance",
    "width",
    "height",
    "alt",
    "title",
    "description",
    "textOrigin",
  ],
  additionalProperties: false,
};
export const RECONCILE_SCHEMA = {
  type: "object",
  properties: {
    blobsWithoutRow: { type: "array", items: { type: "string" } },
    rowsWithoutBlob: { type: "array", items: { type: "string" } },
    legacyKeys: {
      type: "array",
      items: { type: "string" },
      description: "blobs in the 5.x key layout that media-default:id-key-layout recorded; never deleted",
    },
  },
  required: ["blobsWithoutRow", "rowsWithoutBlob", "legacyKeys"],
};
export const FAILURE_LIST = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      message: { type: "string" },
      reason: {
        type: "string",
        enum: ["missing", "unreadable", "not-as-recorded", "copy-write", "unknown"],
        description:
          "missing: the stored bytes are gone; unreadable: the file cannot be read to its end or is not a cleanable format; not-as-recorded: the stored original is not the one the row records; copy-write: the public copy could not be written; unknown: a store refused or the item changed meanwhile",
      },
    },
    required: ["id", "message", "reason"],
  },
};
export const STRIP_STORED_SCHEMA = {
  type: "object",
  properties: {
    ids: {
      type: "array",
      items: { type: "string" },
      description:
        "the items whose stored bytes, row or public copy were rewritten; a following events.emit step announces them",
    },
    unchanged: {
      type: "array",
      items: { type: "string" },
      description: "the items that carry no metadata the upload strips, so nothing was written",
    },
    failed: { ...FAILURE_LIST, description: "the items it could not clean, with the reason; they stay as they were" },
    copyFailed: {
      ...FAILURE_LIST,
      description: "items in ids whose public copy could not be written; media.syncPublic writes it. Absent when none",
    },
    counts: {
      type: "object",
      properties: {
        scanned: { type: "integer" },
        changed: { type: "integer" },
        unchanged: { type: "integer" },
        failed: { type: "integer" },
      },
      required: ["scanned", "changed", "unchanged", "failed"],
    },
    pending: {
      type: "integer",
      description:
        "originals in the library that media.stripStored has not settled yet; run it again until this is 0 or counts only the items whose reason in failed is missing or not-as-recorded, which stay in it until their original is put right",
    },
    next: {
      type: ["string", "null"],
      description: "the id to send as after for the next page, null when the walk reached the end of the library",
    },
  },
  required: ["ids", "unchanged", "failed", "counts", "pending", "next"],
};
export const PUBLIC_SYNC_SCHEMA = {
  type: "object",
  properties: { written: { type: "number" }, removed: { type: "number" }, missing: { type: "number" } },
  required: ["written", "removed", "missing"],
};

const BEING_DELETED = "another request is deleting an item this one touches (`details.reason` `delete-in-progress`)";
export const REMOVE_ERRORS = { 400: "missing id", 503: BEING_DELETED };
export const REMOVE_TRASHED_ERRORS = {
  ...REMOVE_ERRORS,
  409: "the item is not in the trash (`details.reason` `not-trashed`)",
};
export const REMOVE_FOLDER_ERRORS = {
  400: "invalid path",
  404: "folder not found",
  409: "folder not empty or still referenced",
  503: BEING_DELETED,
};
export const RENAME_FOLDER_ERRORS = {
  400: `missing or invalid path, or ${FOLDER_TOO_LONG}, also for a folder inside it`,
  404: "folder not found",
  409: "target folder already exists (`details.reason` `exists`), or the target lies inside the folder (`into-itself`); `details.field` is `path`",
  503: BEING_DELETED,
};
export const UPDATE_ERRORS = {
  400: `invalid name, folder, expectedUpdatedAt, ${TEXTS_REFUSED}, ${TOO_LONG}, or ${KEPT_FIELD}`,
  404: "not found",
  409: 'the folder already has a file with that name (`details.reason` `name-taken`, `details.field: "location"`); or expectedUpdatedAt is stale (`details.reason` `stale`, `details.updatedAt`)',
  503: BEING_DELETED,
};
