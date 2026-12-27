import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { KEPT_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { LANGUAGE_REMOVED, OMISSION_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";

/** The values `details.reason`, and the `reason` of a refused delete, take in content/default, with the situation each one stands for. */
export const CONTENT_REASONS = {
  exists: "a document with this id is stored",
  stale: "the document was changed since it was read",
  unique: "another entry holds a value that must be unique",
  path: "the public path of an entry to restore is taken or reserved",
  conflict: "an entry to restore is refused without a more precise reason",
  confirm: "an entry to restore comes back live, which the request has to confirm",
  incomplete: "a required field would hold nothing in a document that stands live",
  undeclared:
    "the write would delete parts of the stored document that the site no longer declares, and its request does not agree to that number",
  lastTranslation: "the translation to remove is the only one of its document",
  [LANGUAGE_REMOVED]: "an entry to restore is a translation into a language the site no longer has",
  "value-too-deep": `more than ${JSON_DEPTH_LIMIT} lists and objects stand inside each other in a field`,
  "value-too-large":
    "a field is too large to look for parts the site no longer declares, so the entry is not given out",
  "invalid-filter-value": "a filter value does not parse for its field",
  "unsupported-filter-operator": "a field does not take the filter operator",
  "conflicting-filter-operators": "one field is filtered by two operators",
  ...KEPT_REASONS,
  ...OMISSION_REASONS,
  unknown: "the failure names no reason of this list",
} as const;

export type ContentReason = keyof typeof CONTENT_REASONS;
