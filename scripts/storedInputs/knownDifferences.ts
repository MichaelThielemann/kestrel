import type { KnownDifference } from "../../packages/contracts/src/testing/inputFields.ts";

const BLANKS = ["spaces", "tab and line break only", "no-break space only"];

const AI = ["tool", "model"];
const PROVENANCE = AI.flatMap((member) => [
  `media/default media.update $.provenance.${member}`,
  ...["upload", "uploadWithId", "replace"].map((step) => `media/default media.${step} $.provenance as JSON.${member}`),
]);
const MEDIA_TEXTS = ["update", "importTexts"].flatMap((step) =>
  ["alt", "title", "description"].map((text) => `media/default media.${step} $.${text}`),
);
const VERSION = "revisions/default revisions.label:pages $.label";
const CONTENT_TEXTS = [
  ...["create", "update"].flatMap((verb) =>
    ["pages $.title", "news $.title", "news $.body"].map((field) => `content/default content.${verb}:${field}`),
  ),
  "content/default content.set:settings $.description",
];
const PUBLISH = "workflow/default workflow.apply:news?transition=publish $.comment";
const UNPUBLISH = "workflow/default workflow.apply:news?transition=unpublish $.comment";
const NAVIGATION = "validate/jsonschema validate.check:settings.navigation";

/**
 * Where the stored values of like fields differ today, or change without a word in the answer, and what makes them do
 * so. An entry says what is, not what should be. It names the fields that are fewer, which does not make them the ones to
 * change.
 */
export const KNOWN_STORED_DIFFERENCES: readonly KnownDifference[] = [
  {
    fields: [...CONTENT_TEXTS, ...MEDIA_TEXTS, PUBLISH, UNPUBLISH, VERSION],
    probes: ["empty"],
    outcome: "changed: to null",
    reason: "An emptied text is stored as `null`, and the answer shows that without a word about it.",
  },
  {
    fields: PROVENANCE,
    probes: ["empty"],
    outcome: "changed: removed",
    reason:
      "An empty tool or model in the origin of a file is left out of the stored origin. The origin of a text needs both and refuses an empty one.",
  },
  {
    fields: PROVENANCE,
    probes: BLANKS,
    outcome: "unchanged",
    reason:
      "The tool and the model in the origin of a file may be white space alone. The origin of a text refuses that.",
  },
  {
    fields: ["createFolder", "renameFolder"].map((step) => `media/default media.${step} $.path`),
    probes: BLANKS,
    outcome: "refused",
    reason:
      "A folder needs a name. For a file the same value stands for no folder, and the answer names that as a correction.",
  },
  {
    fields: ["content/default content.set:settings $.title", `${NAVIGATION} $[].label`],
    probes: ["null"],
    outcome: "refused",
    reason:
      "The settings have no draft, so what they require must be there with every save, and the JSON Schema of the example sets a minimum length for the label. A page and a news entry are drafts here: an empty title is found when they go live.",
  },
  {
    fields: [`${NAVIGATION} $[].path`],
    probes: ["HTML"],
    outcome: "unchanged",
    reason:
      "The address of a link stays as it was typed inside. The target of a redirect inside the site gets a slash at its start, and the answer names that.",
  },
  {
    fields: [`${NAVIGATION} $[].path`],
    probes: ["special characters"],
    outcome: "unchanged",
    reason:
      "The JSON Schema of the example takes any text as the address of a navigation entry. A redirect refuses a target with a backslash, which a browser reads as a slash.",
  },
];
