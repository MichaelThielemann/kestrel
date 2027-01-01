import type { Schema } from "@michaelthielemann/kestrel-contracts/persistence2";

export const SIZES = "images_sizes";
export const VARIANTS = "images_variants";
export const JOBS = "images_jobs";
export const RETIRED = "images_retired";
export const PRUNED = "images_pruned";
export const HIDDEN = "images_hidden";
export const FRAMING = "images_framing";
export const ITEMS = "images_items";

/** The schema of {@link VARIANTS} this release reads and writes. */
export const VARIANTS_SCHEMA: Schema = {
  mediaId: "string",
  size: "string",
  slot: { type: "string", unique: true },
  spec: "string",
  width: "number",
  height: "number",
  format: "string",
  key: "string",
  bytes: "number",
  state: "string",
  error: "json",
  errorCode: "string",
  attempts: "number",
  updatedAt: "number",
  crop: "string",
  renderedCrop: "string",
  renders: "number",
  originalWidth: "number",
  originalHeight: "number",
  originalHash: "string",
};

/** The secondary indexes of {@link VARIANTS}. */
export const VARIANT_INDEXES: readonly (readonly string[])[] = [["mediaId"], ["size", "state"]];

/** The schema of {@link RETIRED} this release reads and writes. */
export const RETIRED_SCHEMA: Schema = {
  mediaId: "string",
  file: "string",
  slot: { type: "string", unique: true },
  retiredAt: "number",
};

/** The schema of {@link PRUNED} this release reads and writes. */
export const PRUNED_SCHEMA: Schema = {
  mediaId: "string",
  file: "string",
  slot: { type: "string", unique: true },
  prunedAt: "number",
};

/** Every collection this module stores; the persistence handle it is given reaches these and no other. */
export const COLLECTIONS: readonly string[] = [SIZES, VARIANTS, JOBS, RETIRED, PRUNED, HIDDEN, FRAMING, ITEMS];
