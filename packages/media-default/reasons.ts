/** The values `details.reason`, and the `reason` of an item `media.stripStored` could not finish, take in media/default, with the situation each one stands for. */
export const MEDIA_REASONS = {
  "metadata-format": "the file is of a type whose metadata cannot be removed",
  "metadata-unreadable": "the file to store cannot be read to its end, so its metadata cannot be removed",
  "too-many-pixels": "the picture has more pixels than the server takes",
  "type-mismatch": "the new file would be published as another type than the file it replaces",
  "replace-disabled": "replacing the file of an item is switched off",
  "replace-in-progress": "another call replaces the file of the item or has just changed the item",
  "strip-disabled": "removing the metadata of images is switched off",
  stale: "the item changed since it was read",
  trashed: "the item was moved to the trash while its file was replaced",
  deleted: "the item was deleted while its file was replaced",
  "delete-in-progress": "another call is deleting the item",
  missing: "the blob store has no original for the item",
  "not-as-recorded": "the stored original is not the one the row of the item records",
  unreadable: "the stored original cannot be read to its end or is of a type whose metadata cannot be removed",
  "copy-write": "the metadata of the original is removed, but its public copy could not be written",
  exists: "the id or the folder is taken",
  "name-taken":
    "the folder holds another file with this name; `filename` is the stored one, and `shortened` says that it lacks a part of the name that was sent",
  "not-trashed": "the item is not in the trash, so it is not deleted for good",
  "into-itself": "a folder cannot be moved into itself",
  "not-empty": "the folder still holds files or folders",
  "too-long":
    "a folder, a file name or an AI tool or model has more characters than allowed; `field` names it and `limit` the number",
  unknown: "the failure names no reason of this list",
} as const;

export type MediaReason = keyof typeof MEDIA_REASONS;

/** The values the `reason` of a skipped id takes from media/default, with the situation each one stands for. A step of another module can add its own, such as `referenced`. */
export const TRASH_SKIP_REASONS = {
  not_found: "there is no item with this id that the call can act on",
  not_trashed: "the item is not in the trash, so it is neither selected nor deleted",
  delete_started: "the delete of the item has begun, and its file may be gone",
} as const;

/** Why a trash, restore, selection or purge of media/default left an id alone; {@link TRASH_SKIP_REASONS} says what each stands for. */
export type TrashSkipReason = keyof typeof TRASH_SKIP_REASONS;

/** The values the `reason` of an entry in `failed` of `media.purge` takes, with the situation each one stands for. */
export const PURGE_FAILURE_REASONS = {
  "delete-failed": "the delete of the item was tried and did not finish",
  "delete-in-progress": "another call is deleting the item, so this one left it alone",
  "not-tried": "the delete of the item was not tried, because the store refused another item",
} as const;

export type PurgeFailureReason = keyof typeof PURGE_FAILURE_REASONS;
