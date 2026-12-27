import type { ZodPlace } from "./zodUses.ts";

function apart(reason: string, ids: readonly string[]): Record<string, ZodPlace> {
  return Object.fromEntries(ids.map((id) => [id, { apart: reason }]));
}

function read(ids: Readonly<Record<string, readonly string[]>>): Record<string, ZodPlace> {
  return Object.fromEntries(Object.entries(ids).map(([id, inputs]) => [id, { read: inputs }]));
}

const FORMAT = "packages/transfer-default/format.ts";
const CONTENT_ENTRIES = ["transfer/default contentEntrySchema(multi)", "transfer/default contentEntrySchema(single)"];
const MANIFEST = ["transfer/default manifestSchema"];
const MEDIA_ENTRY = ["transfer/default mediaEntrySchema"];
const USER_ENTRY = ["transfer/default userEntrySchema"];
const JSON_FILE = ["transfer/default jsonFileSchema"];

/** Every Zod schema and every check of a value in the packages, a module's `configSchema` apart: the inputs of the register that read it, or why no field comes from it. */
export const ZOD_PLACES: Readonly<Record<string, ZodPlace>> = {
  ...read({
    [`${FORMAT}#contentEntrySchema`]: CONTENT_ENTRIES,
    [`${FORMAT}#jsonFileSchema`]: JSON_FILE,
    [`${FORMAT}#manifestSchema`]: MANIFEST,
    [`${FORMAT}#mediaEntrySchema`]: MEDIA_ENTRY,
    [`${FORMAT}#textOf`]: [...MEDIA_ENTRY, ...USER_ENTRY],
    [`${FORMAT}#userEntrySchema`]: USER_ENTRY,
    [`${FORMAT}: manifestSchema.safeParse`]: MANIFEST,
    "packages/transfer-default/entries.ts: schema.safeParse": CONTENT_ENTRIES,
    "packages/transfer-default/entries.ts: mediaEntrySchema.safeParse": MEDIA_ENTRY,
    "packages/transfer-default/entries.ts: userEntrySchema.safeParse": USER_ENTRY,
    "packages/transfer-default/pack.ts: manifestSchema.safeParse": MANIFEST,
    "packages/transfer-default/pack.ts: schema.safeParse": [...CONTENT_ENTRIES, ...MEDIA_ENTRY, ...USER_ENTRY],
    "packages/transfer-default/staging.ts: jsonFileSchema.safeParse": JSON_FILE,
    "packages/images-default/helpers.ts: sizeSchema.safeParse": ["images/default sizeSchema"],
  }),
  ...apart("a part of a module's configuration, read again for the places its files are at", [
    "packages/backup-blobstore/module.ts: z.object({ key: configSchema.shape.key }).parse",
    "packages/delivery-static/module.ts: z.object({ prefix: configSchema.shape.prefix }).parse",
    "packages/images-default/module.ts: z.object({ prefix, publicPath, publicCopy }).parse",
    "packages/media-default/module.ts: z.object({ prefix, publicPath, publicCopy }).parse",
    "packages/redirects-default/module.ts: z.object({ prefix: configSchema.shape.prefix, key: configSchema.shape.key }).parse",
    "packages/replication-sqlite/module.ts: z.object({ prefix: configSchema.shape.prefix }).parse",
    "packages/transfer-default/module.ts: z.object({ prefix: configSchema.shape.prefix }).parse",
  ]),
  ...apart("the file in which an operator describes the environments", [
    "packages/ops/src/environments.ts#file",
    "packages/ops/src/environments.ts: file.safeParse",
  ]),
  ...apart("what Cloud Foundry answers, and the droplet the target saved itself", [
    ...[
      "appSchema",
      "currentDropletSchema",
      "deploymentsSchema",
      "dropletSchema",
      "eventsSchema",
      "newestRevisionSchema",
      "pageSchema",
      "processConfigurationSchema",
      "processSchema",
      "revisionSchema",
      "statsSchema",
      "variablesSchema",
    ].map((name) => `packages/target-cloudfoundry/src/reads.ts#${name}`),
    ...["actionSchema", "currentDropletSchema", "eventsSchema"].map(
      (name) => `packages/target-cloudfoundry/src/target.ts#${name}`,
    ),
    ...["currentSchema", "savedHeader"].map((name) => `packages/target-cloudfoundry/src/droplets.ts#${name}`),
    "packages/target-cloudfoundry/src/droplets.ts: dropletSchema.safeParse",
    "packages/target-cloudfoundry/src/droplets.ts: savedHeader.safeParse",
    "packages/target-cloudfoundry/src/target.ts: schema.safeParse",
  ]),
  ...apart("no check of an input: one reads the schema of a configuration, one decodes a picture", [
    ...["collectVariables.effective", "unwrap"].map((name) => `packages/core/src/zodSchema.ts#${name}`),
    "packages/images-default/setup.ts: deps.decode",
  ]),
};

function because(reason: string, steps: readonly string[]): Record<string, string> {
  return Object.fromEntries(steps.map((step) => [step, reason]));
}

/** Every step that reads the body and declares no input, without its argument, and why its values are no fields here. */
export const STEPS_WITHOUT_INPUT: Readonly<Record<string, string>> = {
  ...because("they read query parameters, which arrive in the payload as well", [
    "audit/persistence audit.list",
    "authz/roles authz.fields",
    "content/default content.translationRefusals",
    "inbox/default inbox.list",
    "presence/memory presence.peek",
    "revisions/default revisions.dropCopy",
    "site/default site.indexPath",
    "transfer/default transfer.exportPart",
  ]),
  ...because("they judge a write whose values the step behind them declares", [
    "content/default content.complete",
    "content/default content.planComplete",
    "media/default media.expectTexts",
    "revisions/default revisions.keepLive",
    "workflow/default workflow.guard",
  ]),
  ...because("they read what an event or an earlier step put there", [
    "authn/multi authn.checkRecipient",
    "authn/single authn.checkRecipient",
    "bulk/default bulk.expectUntranslated",
    "bulk/default bulk.recordCorrectedWrite",
    "bulk/default bulk.recordRestore",
    "content/default content.anonymizeTrashActor",
    "migrations/default migrations.upgrade",
  ]),
};
