import type { KnownDifference } from "../../packages/contracts/src/testing/inputFields.ts";

const BLANKS = ["spaces", "tab and line break only", "no-break space only"];
const LINES = ["outer spaces", "tab", "line break", "CRLF"];
const EVERY_TEXT = [...BLANKS, ...LINES, "HTML", "script", "special characters", "U+0007", "U+0000", "mixed case", "decomposed character", "zero-width space", "unpaired surrogate"];

const AI = ["tool", "model"];
const PROVENANCE = AI.flatMap((member) => [`media/default media.update $.provenance.${member}`, ...["upload", "uploadWithId", "replace"].map((step) => `media/default media.${step} $.provenance as JSON.${member}`)]);
const MEDIA_TEXTS = ["update", "importTexts"].flatMap((step) => ["alt", "title", "description"].map((text) => `media/default media.${step} $.${text}`));
const VERSION = "revisions/default revisions.label:pages $.label";
const CONTENT_TEXTS = ["content/default content.create:news $.body", "content/default content.update:news $.body", "content/default content.set:settings $.description"];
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
    fields: [UNPUBLISH],
    probes: EVERY_TEXT,
    outcome: "changed: to null",
    reason: "The workflow takes no comment for this transition. One that is sent is left out of the history, and the answer does not say so; for the two characters no text column holds it even names a stored text.",
  },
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
    reason: "An empty tool or model in the origin of a file is left out of the stored origin. The origin of a text needs both and refuses an empty one.",
  },
  {
    fields: PROVENANCE,
    probes: BLANKS,
    outcome: "unchanged",
    reason: "The tool and the model in the origin of a file may be white space alone. The origin of a text refuses that.",
  },
  {
    fields: ["createFolder", "renameFolder"].map((step) => `media/default media.${step} $.path`),
    probes: BLANKS,
    outcome: "refused",
    reason: "A folder needs a name. For a file the same value stands for no folder, and the answer names that as a correction.",
  },
  {
    fields: ["content/default content.set:settings $.title", `${NAVIGATION} $[].label`],
    probes: ["null", "empty"],
    outcome: "refused",
    reason: "The settings have no draft, so what they require must be there with every save, and the JSON Schema of the example sets a minimum length for the label. A page and a news entry are drafts here: an empty title is found when they go live.",
  },
  {
    fields: [`${NAVIGATION} $[].path`],
    probes: [...BLANKS, ...LINES, "HTML", "special characters", "U+0007"],
    outcome: "unchanged",
    reason: "The JSON Schema of the example declares the address of a navigation entry as any text, without the mark that makes `validate.check` correct and judge an address. The redirects module does both for its own.",
  },
];
