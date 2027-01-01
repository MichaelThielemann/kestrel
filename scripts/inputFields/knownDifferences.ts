import type { KnownDifference, KnownLimits } from "../../packages/contracts/src/testing/inputFields.ts";

const BLANKS = ["spaces", "tab and line break only", "no-break space only"];
const EVERY_TEXT = [
  ...BLANKS,
  "outer spaces",
  "tab",
  "line break",
  "CRLF",
  "HTML",
  "script",
  "special characters",
  "U+0007",
  "U+0000",
  "decomposed character",
  "zero-width space",
  "mixed case",
  "unpaired surrogate",
];

const at = (step: string, ...paths: string[]): string[] => paths.map((path) => `${step} ${path}`);

const createEvery = (...fields: string[]): string[] =>
  at("content/default content.create:every_type", ...fields.map((field) => `$.${field}`));
const updateEvery = (...fields: string[]): string[] =>
  at("content/default content.update:every_type", ...fields.map((field) => `$.${field}`));
const mediaEntry = (...paths: string[]): string[] => at("transfer/default mediaEntrySchema", ...paths);

const LINK_PARTS = at(
  "validate/jsonschema validate.check:pages.body",
  ...["url", "email", "tel", "hash"].map((part) => `$[]<hero>.props.cta.${part}`),
);
const NAVIGATION_PATH = "validate/jsonschema validate.check:settings.navigation $[].path";
const CORRECTED_LINK =
  "`validate.check` corrects an address the JSON Schema marks, and the answer names that. The target of a redirect is judged here by its declaration alone; `redirects.validate` corrects it as well, as `scripts/storedInputs.test.ts` proves.";

/**
 * Where fields of one kind answer a probe differently today, and what makes them do so. An entry says what is, not what
 * should be. It names the fields that are fewer, which does not make them the ones to change.
 */
export const KNOWN_DIFFERENCES: readonly KnownDifference[] = [
  {
    fields: [
      ...["text", "richtext", "json", "ref"].flatMap((type) => [
        ...createEvery(type, `${type}_optional`),
        ...updateEvery(type, `${type}_optional`),
      ]),
      ...["create", "update"].flatMap((verb) => [
        ...at(`content/default content.${verb}:pages`, "$.title", "$.body", "$.seo", "$.hero", "$.parent"),
        ...at(`content/default content.${verb}:news`, "$.title", "$.body"),
      ]),
      ...at("content/default content.set:settings", "$.title", "$.description", "$.navigation"),
      ...at("content/default content.set:redirects", "$.rules"),
    ],
    probes: ["U+0000", "unpaired surrogate"],
    outcome: 'corrected: to "{sample}{sample}"',
    reason:
      "The check of the content module takes out the two characters no text column holds. The other fields are judged here by their declaration alone; the steps that store such a text take them out as well and name them in the answer, as `scripts/storableInputs.test.ts` proves.",
  },
  {
    fields: mediaEntry(
      ...["alt", "title", "description"].flatMap((text) =>
        ["tool", "model"].map((member) => `$.locales.*.textOrigin.${text}.${member}`),
      ),
    ),
    probes: BLANKS,
    outcome: "refused",
    reason:
      "A transfer file takes the AI tool of a text only with a visible character. The AI tool of a file's provenance, in the same file and in `media.update`, has no such rule. The declared input of the media steps has none for a text's tool either; the module checks that one itself.",
  },
  {
    fields: [
      ...["text", "richtext"].flatMap((type) => [
        ...createEvery(type, `${type}_optional`),
        ...updateEvery(type, `${type}_optional`),
      ]),
      ...["create", "update"].flatMap((verb) => [
        ...at(`content/default content.${verb}:pages`, "$.title"),
        ...at(`content/default content.${verb}:news`, "$.title", "$.body"),
      ]),
      ...at("content/default content.set:settings", "$.title", "$.description"),
    ],
    probes: ["empty"],
    outcome: "changed: to null",
    reason:
      "The content model stores an empty text as `null`, and the answer shows that without a word about it. The other fields are judged here by their declaration alone; the steps that store such a text store `null` as well.",
  },
  {
    fields: updateEvery("slug", "date", "json"),
    probes: ["null"],
    outcome: "refused",
    reason:
      "An update may leave out a field the content model requires, but not set it to `null`. A text takes `null` as its empty value, and a localized field is judged when the language goes live.",
  },
  {
    fields: at("validate/jsonschema validate.check:settings.navigation", "$[].label"),
    probes: ["null", "empty"],
    outcome: "refused",
    reason:
      "The JSON Schema of the example needs a label in every navigation entry. The required texts of the content model and of the blocks may be empty: such a text is found when the document goes live.",
  },
  {
    fields: at("validate/jsonschema validate.check:redirects.rules", "$[].from"),
    probes: ["null", "empty"],
    outcome: "refused",
    reason:
      "The JSON Schema of the example needs a source in every redirect. The paths of a moved page come from the site module, where `null` stands for no address.",
  },
  {
    fields: [...LINK_PARTS, NAVIGATION_PATH],
    probes: ["outer spaces"],
    outcome: "corrected: trimmed",
    reason: CORRECTED_LINK,
  },
  {
    fields: [...LINK_PARTS, NAVIGATION_PATH],
    probes: ["tab", "line break", "CRLF", "U+0007", "U+0000", "unpaired surrogate"],
    outcome: 'corrected: to "{sample}{sample}"',
    reason: CORRECTED_LINK,
  },
  {
    fields: LINK_PARTS,
    probes: BLANKS,
    outcome: "corrected: removed",
    reason:
      "An address nothing is left of after the correction is left out of the link, and the answer names that. The target of a redirect is judged here by its declaration alone.",
  },
  {
    fields: LINK_PARTS,
    probes: ["empty"],
    outcome: "changed: removed",
    reason:
      "An address sent empty is left out of the link without a word, since nothing typed is lost. The target of a redirect is judged here by its declaration alone.",
  },
  {
    fields: LINK_PARTS,
    probes: ["null"],
    outcome: "unchanged",
    reason:
      "The JSON Schema of the example takes `null` for each address of a link, as for its label. A redirect needs its target.",
  },
  {
    fields: [NAVIGATION_PATH],
    probes: BLANKS,
    outcome: "refused",
    reason:
      "The JSON Schema of the example needs an address in every navigation entry, and none is left after the correction. The target of a redirect is judged here by its declaration alone.",
  },
  {
    fields: at("transfer/default userEntrySchema", "$.username"),
    probes: ["empty"],
    outcome: "refused",
    reason:
      "A transfer file sets a minimum length for the account name. The declared input of the account steps has none: the module refuses an empty name itself, and at a sign-in it matches no account.",
  },
  {
    fields: at("transfer/default userEntrySchema", "$.roles[]"),
    probes: ["empty"],
    outcome: "refused",
    reason:
      "A transfer file sets a minimum length for a role. The declared input of the account steps has none: the module refuses a blank role itself.",
  },
  {
    fields: at("transfer/default manifestSchema", "$.areas.content.*.locales[]"),
    probes: ["empty", ...EVERY_TEXT.filter((probe) => probe !== "mixed case")],
    outcome: "refused",
    reason:
      "A transfer file takes only the form of a language tag, since it can name a language this site does not have. The steps declare any text and compare it with the languages of the configuration.",
  },
  {
    fields: at("site/default site.previewPath:pages", "$.slug"),
    probes: EVERY_TEXT,
    outcome: "unchanged",
    reason:
      "The preview of a page's address declares any text that is not empty. The slug fields of the content model declare the form of a slug.",
  },
  {
    fields: at("images/default sizeSchema", "$.name"),
    probes: ["empty", ...EVERY_TEXT],
    outcome: "refused",
    reason:
      "The schema that stores an image size asks for a name of lower-case letters, digits and hyphens. The declared input of `images.register` before it says only text, as that of `images.prune`, which looks a name up.",
  },
  {
    fields: at("images/default sizeSchema", "$.fit", "$.format"),
    probes: ["missing"],
    outcome: 'changed: to "{sample}"',
    reason:
      "The schema that stores an image size fills in the first choice. The declared input of `images.register` before it lets the member be left out.",
  },
  {
    fields: at("images/default sizeSchema", "$.quality"),
    probes: ["missing"],
    outcome: "changed: to 82",
    reason:
      "The schema that stores an image size fills in the default quality. The declared input of `images.register` before it lets the member be left out.",
  },
  {
    fields: at("transfer/default manifestSchema", "$.createdAt"),
    probes: EVERY_TEXT,
    outcome: "refused",
    reason:
      "A transfer file carries an ISO 8601 date and time in its schema. `replication.prepareRestore` declares a number or any text and reads the text as a date itself.",
  },
  {
    fields: at("transfer/default jsonFileSchema", "$.manifest"),
    probes: ["null"],
    outcome: "unchanged",
    reason:
      "The schema of a transfer file in its JSON shape takes anything as the manifest, which has a schema of its own. A required field of the content model with any value refuses `null`, as every required field but a text does.",
  },
  {
    fields: at("transfer/default manifestSchema", "$.createdAt"),
    probes: ["ISO date"],
    outcome: "refused",
    reason:
      "A transfer file needs the time beside the date. `replication.prepareRestore` declares a number or any text and reads a date alone as its first moment.",
  },
  ...Object.entries({ "ISO date": Date.UTC(2026, 0, 31), "ISO date and time": Date.UTC(2026, 0, 31, 12) }).map(
    ([probe, moment]): KnownDifference => ({
      fields: [...createEvery("date", "date_optional"), ...updateEvery("date", "date_optional")],
      probes: [probe],
      outcome: `changed: to ${moment}`,
      reason:
        "A date field takes a date as text and holds the milliseconds of the same moment, a date alone as midnight UTC. `docs/api.md` says so, the answer gives the milliseconds and no word about the change.",
    }),
  ),
  {
    fields: at("replication/sqlite replication.snapshot", "$.expectedNewerGeneration"),
    probes: ["null"],
    outcome: "unchanged",
    reason:
      "`null` says that the caller saw no newer generation, or that it was unknown. The other keys of an earlier answer are left out when there is none.",
  },
  {
    fields: [
      "bulk/default bulk.start:<arg> $.selection.entries[].translationOf",
      ...["create", "update"].flatMap((verb) => at(`content/default content.${verb}:pages`, "$.hero", "$.parent")),
      ...createEvery("ref_optional"),
      ...updateEvery("ref", "ref_optional"),
    ],
    probes: ["empty"],
    outcome: "refused",
    reason:
      "The content model and the start of a bulk job take no empty id. The other steps declare any text and find nothing under an empty one, or take it as not given.",
  },
  {
    fields: ["bulk/default bulk.start:<arg> $.selection.entries[].id", ...createEvery("ref")],
    probes: ["empty"],
    outcome: "refused",
    reason:
      "The content model and the start of a bulk job take no empty id. The other steps that need an id declare any text.",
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
    reason:
      "The declaration of these references lists `null` as well, for no picture, no parent, nobody who takes over the history of an account, or an event that carries no single id. The others are entries of a list or are left out when they name nothing.",
  },
  {
    fields: [
      ...createEvery("boolean_optional", "number_optional", "enum_optional"),
      ...updateEvery("boolean_optional", "number_optional", "enum_optional"),
      ...["news", "pages"].map((type) => `content/default content.update:${type} $.status`),
      "validate/jsonschema validate.check:pages.body $[]<columns>.props.ratio",
    ],
    probes: ["null"],
    outcome: "unchanged",
    reason:
      "A field of a document takes `null` where it may be empty, and on an update also where each language needs it, which is judged when the language goes live. An option of a step or a member of a transfer file is left out instead.",
  },
];

/**
 * The kinds whose fields declare different numbers of characters today, and what sets them. An entry says what is, not
 * which number should be. A field more or less, another number, or two fields that swap theirs make it fail.
 */
export const KNOWN_LIMITS: readonly KnownLimits[] = [
  {
    kind: "account name",
    limits: {
      320: [
        "authn/multi authn.login",
        "authn/single authn.login",
        "mfa/totp mfa.startSetup",
        "ratelimit/memory ratelimit.check:login",
        "ratelimit/memory ratelimit.check:passwordCheck",
        "ratelimit/memory ratelimit.rememberDevice:<arg>",
      ].flatMap((step) => at(step, "$.username")),
    },
    others: { limit: "200", fields: 7 },
    reason:
      "The 320 of a sign-in bounds the request and is no rule for names, so that an account stored under a longer name still signs in. Every way that gives an account its name declares 200.",
  },
  {
    kind: "multi-line text",
    limits: {
      2000: [
        ...["publish", "unpublish"].flatMap((transition) =>
          at(`workflow/default workflow.apply:news?transition=${transition}`, "$.comment"),
        ),
        ...["media.update", "media.importTexts"].flatMap((step) =>
          at(`media/default ${step}`, "$.alt", "$.title", "$.description"),
        ),
      ],
    },
    others: { limit: "none", fields: 8 },
    reason:
      "The comment of a transition and the texts of a file declare 2000. The content model has no limit for a text, and a transfer file's own schema leaves the texts of a file to the step that writes them.",
  },
  {
    kind: "one-line text",
    limits: { 200: at("revisions/default revisions.label:pages", "$.label") },
    others: { limit: "none", fields: 12 },
    reason:
      "The name of a version declares 200. The content model and the example's own schemas have no limit for a text.",
  },
];
