import type { TransferJobReason, TransferLimit } from "./reasons.ts";

/** The fix for a file over a limit, by the limit its refusal names. */
export const LIMIT_HINTS: Readonly<Partial<Record<TransferLimit, string>>> = {
  maxArchiveBytes: "send a smaller file, or raise maxArchiveBytes",
  maxParts: "send larger parts, or raise maxParts",
  maxUncompressedBytes: "raise maxUncompressedBytes, or export less at once",
  maxEntries: "raise maxEntries, or export less at once",
  maxImportEntries: "raise maxImportEntries, or export less at once",
  maxEntryBytes: "raise maxEntryBytes",
  maxJsonBytes: "send the file as a ZIP archive, or raise maxJsonBytes",
} satisfies Record<Exclude<TransferLimit, "maxOpenUploads">, string>;

/** The fix for an export that failed because `ref` fields hold values that are not ids. */
export const NOT_A_REFERENCE_HINT = "choose the entry again in each of these fields or empty it, then export again";

/** The fix for an export that failed because the store has lost the files of media items. */
export const MEDIA_FILE_MISSING_HINT =
  "replace the file of each of these media items or delete the item, then export again";

/** The fix for an export that failed because its entries changed during every read. */
export const KEPT_CHANGING_HINT = "export again when fewer entries are being created, changed or deleted";

/** The fix for an export that failed, by the reason of its job. */
export const EXPORT_HINTS = {
  attempts: "look in the log for a restart of the server; when one read takes longer than stuckAfterSeconds, raise it",
  "withheld-fields": "export with an account that sees every field, or leave the area out of the export",
  expired:
    "run transfer.advance every minute; when the export kept moving, export less at once or raise jobRetentionDays",
  "invalid-entry":
    "change what is named for each entry: shorten a value that is too long, choose the entry again or empty the field where a value is not an id, replace the file of a media item that lost it or delete the item, let the read pipeline show a member that is missing; then export again",
  "kept-changing": KEPT_CHANGING_HINT,
  "media-file-missing": MEDIA_FILE_MISSING_HINT,
  "not-a-reference": NOT_A_REFERENCE_HINT,
} as const satisfies Partial<Record<TransferJobReason, string>>;

export const BLOCK_FIELDS_HINT =
  "name the json fields that hold blocks as blockFields on the export route of the collection";
export const UPLOAD_AGAIN_HINT = "upload the file again";
export const OPEN_UPLOADS_HINT =
  "finish an open upload by opening it again with the same size and SHA-256, cancel one, wait until transfer.sweep removes them after uploadTtlSeconds, or raise maxOpenUploads";
