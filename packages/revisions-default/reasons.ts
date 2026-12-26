import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { KEPT_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";

/** The values `details.reason` takes in a failure of revisions/default, with the situation each one stands for. */
export const REVISIONS_REASONS = {
  stale: "the working copy or the document was changed since it was read",
  tooLarge: "the working copy is larger than maxSnapshotBytes",
  sameActor: "the person who saved into the working copy tries to apply it",
  workingCopy: "the version is live, so its content changes only by applying a working copy",
  "kept-field": KEPT_REASONS["kept-field"],
  "value-too-deep": `more than ${JSON_DEPTH_LIMIT} lists and objects stand inside each other in a field of the working copy`,
  unknown: "the failure names no reason of this list",
} as const;

export type RevisionsReason = keyof typeof REVISIONS_REASONS;
