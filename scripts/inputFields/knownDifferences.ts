import type { KnownDifference } from "../../packages/contracts/src/testing/inputFields.ts";

const EVERY_TEXT = ["spaces", "tab and line break only", "no-break space only", "outer spaces", "tab", "line break", "CRLF", "HTML", "script", "special characters", "U+0007", "U+0000", "decomposed character", "zero-width space", "unpaired surrogate"];

const at = (step: string, ...paths: string[]): string[] => paths.map((path) => `${step} ${path}`);

const createEvery = (...fields: string[]): string[] => at("content/default content.create:every_type", ...fields.map((field) => `$.${field}`));
const updateEvery = (...fields: string[]): string[] => at("content/default content.update:every_type", ...fields.map((field) => `$.${field}`));
const mediaEntry = (...paths: string[]): string[] => at("transfer/default mediaEntrySchema", ...paths);

/**
 * Where fields of one kind answer a probe differently today, and what makes them do so. An entry says what is, not what
 * should be. It names the fields that are fewer, which does not make them the ones to change.
 */
export const KNOWN_DIFFERENCES: readonly KnownDifference[] = [
  {
    fields: mediaEntry(...["alt", "title", "description"].flatMap((text) => ["tool", "model"].map((member) => `$.locales.*.textOrigin.${text}.${member}`))),
    probes: ["spaces", "tab and line break only", "no-break space only", "tab", "line break", "CRLF", "U+0007", "U+0000"],
    outcome: "refused",
    reason: "A transfer file takes the AI tool of a text only as one line with a visible character. The AI tool of a file's provenance, in the same file and in `media.update`, has no such rule. The declared input of the media steps has none for a text's tool either; the module checks that one itself.",
  },
  {
    fields: mediaEntry("$.locales.*.alt", "$.locales.*.title", "$.locales.*.description"),
    probes: ["missing", "null", "empty"],
    outcome: "refused",
    reason: "In a transfer file the origin of a text needs the text beside it, and the valid file around these fields has an origin for each.",
  },
  {
    fields: ["publish", "unpublish"].map((transition) => `workflow/default workflow.apply:news?transition=${transition} $.comment`),
    probes: ["null"],
    outcome: "refused",
    reason: "The comment of a transition is declared as a text only. The other optional texts are stored values, which `null` clears.",
  },
  {
    fields: at("validate/jsonschema validate.check:pages.body", "$[]<hero>.props.cta.label"),
    probes: ["null"],
    outcome: "refused",
    reason: "The JSON Schema of the example declares this label as a text only. The other optional texts of its blocks, and the optional fields of the content model, take `null` as well.",
  },
  {
    fields: updateEvery("text", "richtext", "slug", "date", "json"),
    probes: ["null"],
    outcome: "refused",
    reason: "An update may leave out a field the content model requires, but not set it to `null`. A localized one takes `null` and is judged when the language goes live.",
  },
  {
    fields: at("revisions/default revisions.label:pages", "$.label"),
    probes: ["null"],
    outcome: "unchanged",
    reason: "The step that names a version needs the member, and `null` takes the name away. The other required texts belong to a document that needs them.",
  },
  {
    fields: at("validate/jsonschema validate.check:settings.navigation", "$[].label"),
    probes: ["empty"],
    outcome: "refused",
    reason: "The JSON Schema of the example sets a minimum length for the label of a navigation entry. The required texts of the content model and of the blocks have none: an empty one is found when the document goes live.",
  },
  {
    fields: at("validate/jsonschema validate.check:redirects.rules", "$[].from"),
    probes: ["null", "empty"],
    outcome: "refused",
    reason: "The JSON Schema of the example needs a source in every redirect. The paths of a moved page come from the site module, where `null` stands for no address.",
  },
  {
    fields: at("validate/jsonschema validate.check:settings.navigation", "$[].path"),
    probes: ["null", "empty"],
    outcome: "refused",
    reason: "The JSON Schema of the example needs an address in every navigation entry. The paths of a moved page come from the site module, where `null` stands for no address.",
  },
  {
    fields: at("transfer/default userEntrySchema", "$.username"),
    probes: ["empty"],
    outcome: "refused",
    reason: "A transfer file sets a minimum length for the account name. The declared input of the account steps has none: the module refuses an empty name itself, and at a sign-in it matches no account.",
  },
  {
    fields: at("transfer/default userEntrySchema", "$.roles[]"),
    probes: ["empty"],
    outcome: "refused",
    reason: "A transfer file sets a minimum length for a role. The declared input of the account steps has none: the module refuses a blank role itself.",
  },
  {
    fields: at("transfer/default manifestSchema", "$.areas.content.*.locales[]"),
    probes: ["empty", ...EVERY_TEXT],
    outcome: "refused",
    reason: "A transfer file takes only the form of a language tag, since it can name a language this site does not have. The steps declare any text and compare it with the languages of the configuration.",
  },
  {
    fields: at("site/default site.previewPath:pages", "$.slug"),
    probes: EVERY_TEXT,
    outcome: "unchanged",
    reason: "The preview of a page's address declares any text that is not empty. The slug fields of the content model declare the form of a slug.",
  },
  {
    fields: at("images/default sizeSchema", "$.name"),
    probes: ["empty", ...EVERY_TEXT],
    outcome: "refused",
    reason: "The schema that stores an image size asks for a name of lower-case letters, digits and hyphens. The declared input of `images.register` before it says only text, as that of `images.prune`, which looks a name up.",
  },
  {
    fields: at("images/default sizeSchema", "$.fit", "$.format"),
    probes: ["missing"],
    outcome: 'changed: to "{sample}"',
    reason: "The schema that stores an image size fills in the first choice. The declared input of `images.register` before it lets the member be left out.",
  },
  {
    fields: at("images/default sizeSchema", "$.quality"),
    probes: ["missing"],
    outcome: "changed: to 82",
    reason: "The schema that stores an image size fills in the default quality. The declared input of `images.register` before it lets the member be left out.",
  },
  {
    fields: at("transfer/default manifestSchema", "$.createdAt"),
    probes: EVERY_TEXT,
    outcome: "refused",
    reason: "A transfer file carries an ISO 8601 date and time in its schema. `replication.prepareRestore` declares a number or any text and reads the text as a date itself.",
  },
  {
    fields: at("transfer/default jsonFileSchema", "$.manifest"),
    probes: ["null"],
    outcome: "unchanged",
    reason: "The schema of a transfer file in its JSON shape takes anything as the manifest, which has a schema of its own. A required field of the content model with any value refuses `null`, as every required field does.",
  },
  {
    fields: at("replication/sqlite replication.snapshot", "$.expectedNewerGeneration"),
    probes: ["null"],
    outcome: "unchanged",
    reason: "`null` says that the caller saw no newer generation, or that it was unknown. The other keys of an earlier answer are left out when there is none.",
  },
  {
    fields: ["bulk/default bulk.start:<arg> $.selection.entries[].translationOf", ...["create", "update"].flatMap((verb) => at(`content/default content.${verb}:pages`, "$.hero", "$.parent")), ...createEvery("ref_optional"), ...updateEvery("ref", "ref_optional")],
    probes: ["empty"],
    outcome: "refused",
    reason: "The content model and the start of a bulk job take no empty id. The other steps declare any text and find nothing under an empty one, or take it as not given.",
  },
  {
    fields: ["bulk/default bulk.start:<arg> $.selection.entries[].id", ...createEvery("ref")],
    probes: ["empty"],
    outcome: "refused",
    reason: "The content model and the start of a bulk job take no empty id. The other steps that need an id declare any text.",
  },
  {
    fields: [
      "authn/multi authn.deleteUser $.reassignTo",
      "authn/multi authn.verifyUser:reassignTo $.reassignTo",
      "authn/multi authn.verifyUser:result.reassignTo $.result.reassignTo",
      ...["generate", "plan", "refresh"].map((verb) => `images/default images.${verb} $.id`),
      "mfa/totp mfa.forget $.id",
      "site/default site.previewPath:pages $.parent",
      "validate/jsonschema validate.check:pages.body $[]<hero>.props.image",
      ...["create", "update"].flatMap((verb) => at(`content/default content.${verb}:pages`, "$.hero", "$.parent")),
      ...createEvery("ref_optional"),
      ...updateEvery("ref_optional"),
    ],
    probes: ["null"],
    outcome: "unchanged",
    reason: "The declaration of these references lists `null` as well, for no picture, no parent, nobody who takes over the history of an account, or an event that carries no single id. The others are entries of a list or are left out when they name nothing.",
  },
  {
    fields: [...createEvery("boolean_optional", "number_optional", "enum_optional"), ...updateEvery("boolean_optional", "number_optional", "enum_optional"), ...["news", "pages"].map((type) => `content/default content.update:${type} $.status`), "validate/jsonschema validate.check:pages.body $[]<columns>.props.ratio"],
    probes: ["null"],
    outcome: "unchanged",
    reason: "A field of a document takes `null` where it may be empty, and on an update also where each language needs it, which is judged when the language goes live. An option of a step or a member of a transfer file is left out instead.",
  },
];
