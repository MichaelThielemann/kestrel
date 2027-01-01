const FILE = {
  archive:
    "the archive cannot be read safely: it is broken or encrypted, or a member is missing, unlisted or unsafely named",
  format: "the file or its manifest does not match the transfer format",
  "format-version": "the file has a version of the transfer format this site does not read",
  "invalid-entry": "an entry does not match the transfer format",
  "duplicate-id": "two entries of an area carry the same id or username",
  checksum: "the bytes do not match their SHA-256",
  limit: "the file or its upload exceeds a limit, which `limit` names",
  unsupported: "the file is neither a ZIP archive nor a JSON object",
} as const;

const NOT_A_REFERENCE = "a ref field holds a value that is not an id, which no import would take";
const WITHHELD =
  "the account that started the export may not see every field of an area, and a file without them would look complete";
const ATTEMPTS = "the work was started `maxAttempts` times without success, and no cause was recorded";
const MEDIA_FILE_MISSING = "a media item is stored, and the store has lost its file, so an export would lack it";
const FILE_MISSING =
  "the staged file of a media item is gone from the blobstore, as after a restore of a backup, which leaves such files out";
const UNKNOWN = "the failure names no reason of this list";

/** Why a request is refused: the values `details.reason` takes in the answers of transfer/default, with the situation each one stands for. */
export const TRANSFER_REQUEST_REASONS = {
  ...FILE,
  phase: "the job is in a phase that does not allow the request; `phase` names it",
  order: "the part is not the one the upload expects next; `expected` names it",
  size: "the parts hold more bytes than the upload was opened with",
  "too-many-uploads": "the user has as many uploads open as the site allows at once",
  "export-running": "another export of the user is still running",
  "part-missing":
    "a stored part of the upload or of the finished export is gone from the blobstore, or not the size it was written with",
  "file-missing": FILE_MISSING,
  creator: "only the user who created the job may do this",
  stop: "the check found entries at which an import with conflictMode stop does not start; `count` says how many",
  "withheld-fields": WITHHELD,
  "none-failed": "the job has no failed entry and no unlinked reference to try again",
  "omit-hidden-blocks": "no chosen collection has block fields that omitHiddenBlocks could apply to",
  "remove-hidden-blocks":
    "removeHiddenBlocks was asked for with a conflictMode that never writes over a stored document",
  unknown: UNKNOWN,
} as const;

/** Why a job ended in phase `failed`: the values `failure.reason` of a job and `reason` of `transfer.failed` take, with the situation each one stands for. */
export const TRANSFER_JOB_REASONS = {
  ...FILE,
  "file-missing": FILE_MISSING,
  model: "a collection of the export is not in the content model",
  route: "the export pipeline of an area is not configured any more",
  plan: "the stored export does not say what it reads",
  "not-a-reference": NOT_A_REFERENCE,
  "media-file-missing": MEDIA_FILE_MISSING,
  read: "an area of the export could not be read; `cause` holds the reason a failed run gave",
  forbidden: "the user who started the export has no right to read an area",
  "withheld-fields": WITHHELD,
  unauthenticated: "the user who started the export could not be identified when an area was read",
  "kept-changing": "entries of an area were created, changed or deleted during every read of it, so no file was made",
  attempts: ATTEMPTS,
  expired: "the export was still running when its time was over",
  unknown: UNKNOWN,
} as const;

/** What the report says about an entry: the values `reason`, `check.reason`, `overwrite.reason`, the `reason` of a note and, when no run left a cause, `failure.reason` take, with the situation each one stands for. */
export const TRANSFER_ENTRY_REASONS = {
  "missing-target": "a ref field points at an entry of the file that is not imported, and includeBroken is off",
  "required-cycle": "entries refer to each other in required fields, so none of them can be written first",
  "path-duplicate": "another entry of the file gets the same public path",
  "no-route": "the site has no import pipeline that writes entries of this kind",
  "references-not-rewritten":
    "the entry needs new ids, and the import pipeline of its collection does not rewrite references",
  "check-failed": "the check of the entry failed; `failure` says at which step and why",
  "no-outcome": "the entry was started and no outcome of the run was recorded",
  "links-no-outcome":
    "the entry was written, and whether its cut references were filled in is not known, since no outcome of that run was recorded",
  attempts: ATTEMPTS,
  invalid: "the check found the entry invalid and named no reason",
  conflict: "the entry collides with a stored one, and the check named no reason",
  changed: "the site holds the entry with other content, and the import does not write over it",
  "changed-since-check":
    "somebody changed or deleted the stored document or account after the check, so the import leaves it alone; check the file again to compare it with what is stored now",
  "version-not-noted":
    "the check noted no version of the stored document or no state of the stored account, so nobody can tell whether it was changed since, and the import leaves it alone; check the file again to compare it with what is stored now",
  "same-account":
    "another entry of the file stands for the same stored account, and the import has already changed the account with that one; keep one entry per account in the file and check it again",
  "not-checked": "the check pass has no result for the entry",
  "broken-reference":
    "a ref field, link or media id in the entry points at something neither the file nor the site holds, and includeBroken is off",
  "hidden-blocks": "the stored document has hidden blocks the file lacks, and removeHiddenBlocks is off",
  "undeclared-content":
    "the stored document has parts the site no longer declares, which the write would delete, and removeUndeclared is off",
  "undeclared-in-file":
    "the entry has parts in the file that the site does not declare, and removeUndeclared, which imports it without them, is off",
  incomplete: "a required field of live content is empty: the entry is left out or, with a note, written offline",
  "parent-not-imported": "the document or media item the entry belongs to is not stored",
  "own-account": "the entry is the account that runs the import, which an import never changes",
  "invalid-entry": FILE["invalid-entry"],
  "not-a-reference": NOT_A_REFERENCE,
  "media-file-missing": MEDIA_FILE_MISSING,
  stopped: "an import with conflictMode stop ended at an earlier failed entry",
  "relink-not-run": "the job was cancelled before the references cut from the entry were filled in",
  "target-not-imported":
    "the entry is written without a reference, because the import did not write the entry it refers to",
  "exists-possibly-written-by-this-job":
    "an entry with this id is stored, and an earlier run of this job may have written it",
  "written-before-lost-outcome": "an earlier run of this job wrote the entry, and its outcome was lost",
  "text-kept":
    "a note, and the reason of an entry of which no text was written: the media item holds another text in this language, so the text of the file was left out",
  "framing-kept":
    "a note, and the reason of the entry of a framing that was not written: the media item holds another focus or other crops, so those of the file were left out",
  "state-not-kept": "a note: the workflow state of the file was not kept",
  corrected: "a note: a value of the file was stored in a corrected form",
  "corrected-more":
    "a note: more values of the entry were stored in a corrected form than the 50 named one by one; it gives the number of all and that of each change, and the values are in the file as sent and in the entry as stored",
  differs: "the site holds the entry with other content",
  unique: "another stored entry holds a value that must be unique",
  exists: "a media item with this id is stored with other bytes or in another place",
  location: "another file with this name is stored in the folder",
  "same-file": "the same file is stored in this folder under another id",
  username: "another account has this username",
  path: "the public path of the entry is taken or reserved",
  unknown: UNKNOWN,
} as const;

export type TransferRequestReason = keyof typeof TRANSFER_REQUEST_REASONS;
export type TransferJobReason = keyof typeof TRANSFER_JOB_REASONS;
export type TransferEntryReason = keyof typeof TRANSFER_ENTRY_REASONS;

/** Why a file is refused while it is staged; the request and the job then carry the same reason. */
export type TransferFileReason = keyof typeof FILE;

/** The values `details.limit` of a refused request and `failure.limit` of a job take, each the config option that was exceeded, with the situation it stands for. */
export const TRANSFER_LIMITS = {
  maxArchiveBytes: "the upload is opened with more bytes than allowed",
  maxParts: "the upload is sent in more parts than allowed",
  maxUncompressedBytes: "the members of the archive inflate to more bytes than allowed",
  maxEntries: "the archive has more members than allowed",
  maxImportEntries: "the file holds more entries than allowed",
  maxEntryBytes: "an entry, a line or the manifest is longer than allowed",
  maxJsonBytes: "a file in the JSON shape is larger than allowed",
  maxOpenUploads: "the user has as many uploads open as allowed",
} as const;

export type TransferLimit = keyof typeof TRANSFER_LIMITS;
