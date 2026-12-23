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
  missing: "the blob store has no original for the item",
  unreadable: "the stored original cannot be read to its end or is of a type whose metadata cannot be removed",
  "copy-write": "the metadata of the original is removed, but its public copy could not be written",
  exists: "the id or the folder is taken",
  "into-itself": "a folder cannot be moved into itself",
  "not-empty": "the folder still holds files or folders",
  unknown: "the failure names no reason of this list",
} as const;

export type MediaReason = keyof typeof MEDIA_REASONS;
