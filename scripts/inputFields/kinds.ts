import type { FieldType } from "../../packages/contracts/src/content.ts";
import type { JsonSchema } from "../../packages/core/src/index.ts";

const UUID = "00000000-0000-4000-8000-000000000001";

/** What is entered in a field, with a value that a field of the kind takes. */
export const KINDS = {
  "one-line text": { about: "a title, a label or a name people read, on one line", sample: "Text" },
  "multi-line text": { about: "a text people read that may hold line breaks", sample: "Text" },
  HTML: { about: "a formatted text", sample: "<p>Text</p>" },
  "account name": { about: "the name somebody signs in with", sample: "alice" },
  "account name beside its id": {
    about: "the name of an account as an earlier answer gave it, sent back next to the id that is read",
    sample: "alice",
  },
  "email address": { about: "the address somebody signs in with", sample: "alice@example.com" },
  password: { about: "a password", sample: "long-enough" },
  "one-time code": { about: "a code that proves a sign-in or a set-up", sample: "123456" },
  "role name": { about: "a role of the configuration", sample: "editor" },
  "AI tool name": { about: "the tool or the model a text or a picture was made with", sample: "Model" },
  reference: { about: "the id of something stored, to look it up", sample: UUID },
  "document id": { about: "the id a transfer file carries a document under", sample: UUID },
  "block id": { about: "the id of a block within its document", sample: "block-1" },
  "opaque key": { about: "a value an earlier answer gave, sent back as it is", sample: "key-1" },
  "request key": { about: "a value a client makes up to recognise a repeated request", sample: "request-1" },
  "media folder": { about: "the path of a folder of media", sample: "pictures" },
  "file name": { about: "the name of a file", sample: "photo.jpg" },
  "media type": { about: "the type of a file, such as image/jpeg", sample: "image/jpeg" },
  "origin as text": { about: "who made an uploaded file, as a word or as JSON in a form field", sample: "human" },
  slug: { about: "one part of the address of a page", sample: "about" },
  "site path": { about: "the path of a page of the site", sample: "/about" },
  "link target": {
    about: "where a link or a redirect leads: a path, an address elsewhere, a phone number or an anchor",
    sample: "/contact",
  },
  "redirect status": { about: "the HTTP status of a redirect, as a number or as text", sample: "301" },
  "language code": { about: "the language a text is in", sample: "en" },
  "content type name": { about: "a type of the content model", sample: "pages" },
  "content field name": { about: "a field of the content model", sample: "key" },
  "image size name": { about: "the name of an image size", sample: "wide" },
  "open choice": { about: "one word of a list that later releases may extend", sample: "entries" },
  "query value": { about: "a query parameter carried along in a body", sample: "en" },
  "release number": { about: "the release that wrote a file", sample: "7.0.0" },
  "archive member": { about: "the place of a file in a transfer archive", sample: "files/0" },
  checksum: { about: "a SHA-256 in hexadecimal", sample: "a".repeat(64) },
  "part number": { about: "which part of an upload is sent", sample: "0" },
  "point in time": { about: "a point in time, as milliseconds or as text", sample: "2026-01-01T00:00:00Z" },
  date: { about: "a day or a point in time of the content model", sample: 0 },
  number: { about: "a number", sample: 1 },
  switch: { about: "yes or no", sample: true },
  choice: { about: "one of the values the schema lists", sample: undefined },
  "any value": { about: "any JSON value, judged elsewhere if at all", sample: "Text" },
} as const satisfies Record<string, { about: string; sample: unknown }>;

export type Kind = keyof typeof KINDS;

const CONTENT_KINDS: Readonly<Partial<Record<FieldType, Kind>>> = {
  richtext: "HTML",
  slug: "slug",
  ref: "reference",
  date: "date",
};

/** The kind of a field whose declaration says it: the type of the content model, a list of values, a format or a type other than text. */
export function derivedKind(schema: JsonSchema, contentType?: FieldType): Kind | undefined {
  if (contentType !== undefined && CONTENT_KINDS[contentType] !== undefined) return CONTENT_KINDS[contentType];
  if (Array.isArray(schema.enum) || Object.hasOwn(schema, "const")) return "choice";
  if (schema.format === "html") return "HTML";
  if (schema.format === "date-time") return "point in time";
  if (schema.type === undefined) return "any value";
  if (schema.type === "boolean") return "switch";
  return schema.type === "number" || schema.type === "integer" ? "number" : undefined;
}

type Paths = Readonly<Record<string, Kind>>;

const CREDENTIALS: Paths = { "$.username": "account name", "$.email": "email address", "$.password": "password" };
const ACCOUNT: Paths = { "$.username": "account name", "$.roles[]": "role name" };
const IDS: Paths = { "$.ids[]": "reference" };
const ID_OR_IDS: Paths = { "$.id": "reference", ...IDS };
const MOVES: Paths = {
  "$.moves[].type": "content type name",
  "$.moves[].id": "reference",
  "$.moves[].locale": "language code",
  "$.moves[].from": "site path",
  "$.moves[].to": "site path",
};
const REDIRECTS: Paths = {
  "$.rules[].from": "site path",
  "$.rules[].to": "link target",
  "$.rules[].status": "redirect status",
};
const UPLOAD: Paths = { "$.folder": "media folder", "$.provenance": "origin as text" };
const TAKEN_OVER: Paths = { ...UPLOAD, "$.filename": "file name" };
const COMMENT: Paths = { "$.comment": "multi-line text" };
const EXPORT: Paths = { "$.content[]": "content type name", "$.locales[]": "language code" };
const COUNTED_LOGIN: Paths = { "$.username": "account name", "$.email": "email address" };

function originOf(at: string): Paths {
  return Object.fromEntries(
    ["alt", "title", "description"].flatMap((text) =>
      ["tool", "model"].map((member) => [`${at}.textOrigin.${text}.${member}`, "AI tool name"]),
    ),
  );
}

const mediaTexts = (at: string): Paths => ({
  [`${at}.alt`]: "multi-line text",
  [`${at}.title`]: "multi-line text",
  [`${at}.description`]: "multi-line text",
  ...originOf(at),
});
const reassignTo = (at: string): Paths => ({
  [at]: "reference",
  [`${at}<object>.id`]: "reference",
  [`${at}<object>.name`]: "account name beside its id",
});

/** The kind of every field whose declaration does not say it, by the step or schema that takes it and the path in its input. */
export const FIELD_KINDS: Readonly<Record<string, Paths>> = {
  "authn/multi authn.changePassword": { "$.currentPassword": "password", "$.newPassword": "password" },
  "authn/multi authn.confirmPassword": { "$.password": "password" },
  "authn/multi authn.createUser": { ...ACCOUNT, "$.password": "password" },
  "authn/multi authn.createUserWithRoles:<arg>": { "$.username": "account name", "$.password": "password" },
  "authn/multi authn.deleteUser": { "$.reassignTo": "reference" },
  "authn/multi authn.importUser": ACCOUNT,
  "authn/multi authn.login": { ...CREDENTIALS, "$.code": "one-time code" },
  "authn/multi authn.planImport": ACCOUNT,
  "authn/multi authn.setPassword": { "$.password": "password" },
  "authn/multi authn.updateImportedUser": ACCOUNT,
  "authn/multi authn.updateUser": ACCOUNT,
  "authn/multi authn.verifyUser:reassignTo": reassignTo("$.reassignTo"),
  "authn/multi authn.verifyUser:result.reassignTo": reassignTo("$.result.reassignTo"),
  "authn/single authn.login": { "$.username": "account name", "$.password": "password", "$.code": "one-time code" },
  "backup/blobstore backup.restore": { "$.key": "opaque key" },
  "bulk/default bulk.loadEntry:<arg>": { "$.jobId": "reference", "$.entry": "reference" },
  "bulk/default bulk.start:<arg>": {
    "$.requestKey": "request key",
    "$.selection.kind": "open choice",
    "$.selection.job": "reference",
    "$.selection.entries[].id": "reference",
    "$.selection.entries[].translationOf": "reference",
    "$.body.folder": "media folder",
    "$.query.*": "query value",
  },
  "content/default content.create:every_type": { "$.text": "one-line text", "$.text_optional": "one-line text" },
  "content/default content.create:news": { "$.title": "one-line text", "$.body": "multi-line text" },
  "content/default content.create:pages": { "$.title": "one-line text" },
  "content/default content.selectTrash:<arg>": IDS,
  "content/default content.set:settings": { "$.title": "one-line text", "$.description": "multi-line text" },
  "content/default content.update:every_type": { "$.text": "one-line text", "$.text_optional": "one-line text" },
  "content/default content.update:news": { "$.title": "one-line text", "$.body": "multi-line text" },
  "content/default content.update:pages": { "$.title": "one-line text" },
  "delivery/static delivery.checkBuild": { "$.build": "opaque key" },
  "delivery/static delivery.exportData": { "$.type": "content type name" },
  "delivery/static delivery.markMoved": MOVES,
  "delivery/static delivery.republishOutput": {
    "$.type": "content type name",
    "$.docId": "reference",
    "$.locale": "language code",
  },
  "images/default images.generate": ID_OR_IDS,
  "images/default images.plan": ID_OR_IDS,
  "images/default images.prune": { "$.sizes[]": "image size name" },
  "images/default images.refresh": ID_OR_IDS,
  "images/default images.register": { "$.sizes[].name": "image size name" },
  "images/default images.retryFailed": { "$.id": "reference" },
  "images/default sizeSchema": { "$.name": "image size name" },
  "inbox/default inbox.markRead": IDS,
  "inbox/default inbox.remove": IDS,
  "media/default media.createFolder": { "$.path": "media folder" },
  "media/default media.importTexts": { "$.locale": "language code", ...mediaTexts("$") },
  "media/default media.planImport": TAKEN_OVER,
  "media/default media.purge": IDS,
  "media/default media.renameFolder": { "$.path": "media folder" },
  "media/default media.replace": { "$.provenance": "origin as text" },
  "media/default media.restore": IDS,
  "media/default media.selectTrash": IDS,
  "media/default media.stripStored": { "$.after": "opaque key" },
  "media/default media.trash": IDS,
  "media/default media.update": {
    "$.filename": "file name",
    "$.folder": "media folder",
    "$.provenance.tool": "AI tool name",
    "$.provenance.model": "AI tool name",
    "$.locale": "language code",
    ...mediaTexts("$"),
  },
  "media/default media.upload": UPLOAD,
  "media/default media.uploadWithId": TAKEN_OVER,
  "mfa/totp mfa.check": { "$.code": "one-time code" },
  "mfa/totp mfa.forget": { "$.id": "reference" },
  "mfa/totp mfa.startSetup": { ...CREDENTIALS, "$.enrollmentCode": "one-time code" },
  "ratelimit/memory ratelimit.check:login": COUNTED_LOGIN,
  "ratelimit/memory ratelimit.check:passwordCheck": COUNTED_LOGIN,
  "ratelimit/memory ratelimit.rememberDevice:<arg>": COUNTED_LOGIN,
  "redirects/default redirects.coveredPaths": { "$.paths[]": "site path" },
  "redirects/default redirects.match": { "$.paths[]": "site path", ...REDIRECTS },
  "redirects/default redirects.recordMoves": MOVES,
  "redirects/default redirects.validate": REDIRECTS,
  "replication/sqlite replication.prepareRestore": { "$.generation": "opaque key", "$.at": "point in time" },
  "replication/sqlite replication.snapshot": { "$.expectedNewerGeneration": "opaque key" },
  "revisions/default revisions.label:pages": { "$.label": "one-line text" },
  "site/default site.previewPath:pages": {
    "$.id": "reference",
    "$.locale": "language code",
    "$.slug": "slug",
    "$.parent": "reference",
  },
  "transfer/default contentEntrySchema(multi)": { "$.id": "document id", "$.locales.*.ref": "document id" },
  "transfer/default contentEntrySchema(single)": { "$.locales.*.ref": "document id" },
  "transfer/default manifestSchema": {
    "$.kestrelVersion": "release number",
    "$.areas.content.*.locales[]": "language code",
    "$.areas.content.*.hiddenBlocksOmitted[]": "content field name",
    "$.members.*.sha256": "checksum",
  },
  "transfer/default mediaEntrySchema": {
    "$.id": "document id",
    "$.file": "archive member",
    "$.filename": "file name",
    "$.folder": "media folder",
    "$.contentType": "media type",
    "$.checksum": "checksum",
    "$.provenance.tool": "AI tool name",
    "$.provenance.model": "AI tool name",
    ...mediaTexts("$.locales.*"),
  },
  "transfer/default transfer.createUpload": { "$.sha256": "checksum" },
  "transfer/default transfer.describeExport": EXPORT,
  "transfer/default transfer.loadEntry:<arg>": {
    "$.jobId": "reference",
    "$.pass": "opaque key",
    "$.nonce": "opaque key",
  },
  "transfer/default transfer.loadExportChunk:<arg>": { "$.jobId": "reference", "$.nonce": "opaque key" },
  "transfer/default transfer.startExport": EXPORT,
  "transfer/default transfer.uploadPart": { "$.part": "part number" },
  "transfer/default userEntrySchema": { "$.id": "document id", ...ACCOUNT },
  "workflow/default workflow.apply:news?transition=publish": COMMENT,
  "workflow/default workflow.apply:news?transition=unpublish": COMMENT,
  "validate/jsonschema validate.check:pages.body": {
    "$[]<columns>.id": "block id",
    "$[]<hero>.id": "block id",
    "$[]<hero>.props.heading": "one-line text",
    "$[]<hero>.props.image": "reference",
    "$[]<hero>.props.cta.label": "one-line text",
    ...Object.fromEntries(
      ["url", "email", "tel", "hash"].map((part) => [`$[]<hero>.props.cta.${part}`, "link target" as const]),
    ),
    "$[]<image>.id": "block id",
    "$[]<image>.props.image": "reference",
    "$[]<image>.props.alt": "multi-line text",
    "$[]<image>.props.caption": "multi-line text",
    "$[]<prose>.id": "block id",
  },
  "validate/jsonschema validate.check:redirects.rules": { "$[].from": "site path", "$[].to": "link target" },
  "validate/jsonschema validate.check:settings.navigation": { "$[].label": "one-line text", "$[].path": "link target" },
};

/** The member left out of the input around a field, because it has a rule of its own about the field: the origin of a text needs the text. The rule itself is probed nowhere. */
export const LEFT_OUT: Readonly<Record<string, string>> = Object.fromEntries(
  ["alt", "title", "description"].map((text) => [
    `transfer/default mediaEntrySchema $.locales.*.${text}`,
    "$.locales.*.textOrigin",
  ]),
);

/** Samples of fields that take only some values of their kind because of what stands beside them. */
export const FIELD_SAMPLES: Readonly<Record<string, unknown>> = {
  "transfer/default manifestSchema $.areas.content.*.fields.*": "json",
};
