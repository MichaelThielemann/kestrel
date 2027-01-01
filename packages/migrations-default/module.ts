import { z } from "zod";
import { COMPLETENESS } from "@michaelthielemann/kestrel-contracts/completeness";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT_LOCALES } from "@michaelthielemann/kestrel-contracts/content-locales";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { isKept, withoutKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { MIGRATIONS, type Migration, type PendingMigration } from "@michaelthielemann/kestrel-contracts/migrations";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { REVISIONS, type Revisions } from "@michaelthielemann/kestrel-contracts/revisions";
import { VALIDATE } from "@michaelthielemann/kestrel-contracts/validate";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { createMigrations, type MigrationsDefault, type UncleanedField } from "./impl.ts";

export const configSchema = z
  .object({
    migrations: z.array(
      z
        .object({
          id: z.string().min(1),
          collection: z.string().min(1),
          up: z.custom<Migration["up"]>((v) => typeof v === "function", "up must be a function"),
        })
        .strict(),
    ),
    mode: z.enum(["apply", "check", "off"]).default("apply"),
    chunk: z.number().int().min(1).max(500).default(50),
    liveWhen: z
      .record(
        z.string(),
        z.union(
          [z.boolean(), z.object({ field: z.string().min(1), equals: z.string().min(1) }).strict()],
          "must be { field, equals }, true for a collection that is always live or false for one that never is",
        ),
      )
      .default({})
      .meta({ keys: "names" })
      .describe(
        'Per collection when a document is live: { field: "status", equals: "published" }, true where every stored document is, or false where none ever is, which judges as little as no entry; a migration that would put an empty required place into live content fails',
      ),
  })
  .strict();

const LEDGER_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    appliedAt: { type: "number" },
    documents: { type: "number" },
    durationMs: { type: "number" },
  },
  required: ["id", "appliedAt", "documents", "durationMs"],
};
const PENDING_SCHEMA = {
  type: "object",
  properties: { id: { type: "string" }, collection: { type: "string" } },
  required: ["id", "collection"],
};
const UNCLEANED_SCHEMA = {
  type: "array",
  description: "the richtext fields the migrations write, whose HTML is not cleaned",
  items: {
    type: "object",
    properties: {
      migration: { type: "string" },
      collection: { type: "string" },
      field: { type: "string" },
      message: { type: "string" },
      hint: { type: "string" },
    },
    required: ["migration", "collection", "field", "message", "hint"],
  },
};
const DRY_SCHEMA = {
  type: "object",
  properties: {
    dry: { const: true },
    changes: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, documents: { type: "number" } },
        required: ["id", "documents"],
      },
    },
    uncleaned: UNCLEANED_SCHEMA,
  },
  required: ["dry", "changes"],
};
const APPLIED_SCHEMA = {
  type: "object",
  properties: { applied: { type: "array", items: LEDGER_SCHEMA }, uncleaned: UNCLEANED_SCHEMA },
  required: ["applied"],
};

/** The provider of `migrations@1`, with what `migrations.upgrade:<collection>` reads besides it. */
export interface MigrationsInstance extends MigrationsDefault {
  content: Content;
  revisions?: Revisions;
  /** The migrations a start in mode `"off"` left unapplied on a database that holds documents. */
  waiting?: readonly PendingMigration[];
  /** The `richtext` fields the migrations of this start wrote. */
  uncleaned?: readonly UncleanedField[];
}

async function waitingFor(instance: MigrationsDefault, content: Content): Promise<PendingMigration[]> {
  const pending = await instance.check();
  if (isErr(pending)) throw new Error(pending.error.message);
  if (pending.value.length === 0) return [];
  for (const type of Object.keys(content.model().types)) {
    const stored = await content.list(type, {}, { limit: 1 });
    if (isErr(stored)) throw new Error(`migrations: ${type} could not be read: ${stored.error.message}`);
    if (stored.value.total > 0) return pending.value;
  }
  return [];
}

export default defineModule({
  name: "migrations/default",
  provides: [MIGRATIONS],
  requires: [CONTENT, PERSISTENCE, EVENTS],
  optional: [CONTENT_LOCALES, COMPLETENESS, VALIDATE, REVISIONS],
  configSchema,
  emits: ["migrations.applied"],

  async setup(config, deps): Promise<MigrationsInstance> {
    const validate = deps.find(VALIDATE);
    const revisions = deps.find(REVISIONS);
    const completeness = deps.find(COMPLETENESS);
    const content = deps.get(CONTENT);
    const contentLocales = deps.find(CONTENT_LOCALES);
    const instance = await createMigrations(config, {
      content,
      ...(contentLocales === undefined ? {} : { contentLocales }),
      db: deps.get(PERSISTENCE),
      events: deps.get(EVENTS),
      logger: deps.logger,
      localStart: deps.localStart === true,
      ...(completeness === undefined ? {} : { completeness }),
      ...(validate === undefined ? {} : { validate }),
    });
    const waiting = config.mode === "apply" ? [] : await waitingFor(instance, content);
    const nothingToConvert = config.mode === "check" && waiting.length === 0;
    const uncleaned = await instance.runBoot(nothingToConvert ? "apply" : config.mode);
    return { ...instance, content, waiting, uncleaned, ...(revisions === undefined ? {} : { revisions }) };
  },

  attach(m, kestrel) {
    for (const { message, hint } of m.uncleaned ?? [])
      kestrel.warn?.({ check: "migrated-html-not-cleaned", message, hint });
    if (m.waiting === undefined || m.waiting.length === 0) return;
    kestrel.warn?.({
      check: "migration-not-applied",
      message: `migrations: not applied to the stored content: ${m.waiting.map(({ id, collection }) => `${id} (${collection})`).join(", ")}; until then the documents keep the shape these migrations change, and with references-default every delete a reference can forbid is refused`,
      hint: 'start once with `mode: "apply"`, or run a pipeline with `migrations.apply`',
    });
  },

  steps: (m) => ({
    list: async (ctx: Context) => {
      const listed = await m.list();
      if (isErr(listed)) return ctx.fail(listed.error);
      return ok({ ...ctx, result: listed.value });
    },

    apply: async (ctx: Context) => {
      const result = await m.apply(ctx.body.dry === true ? { dry: true } : {});
      if (isErr(result)) return ctx.fail(result.error);
      return ok({ ...ctx, result: result.value });
    },

    upgrade: stepFactory((collection: string) => {
      const revisions = m.revisions;
      if (revisions === undefined) throw new Error(`migrations.upgrade:${collection}: no module provides revisions@1`);
      if (!Object.hasOwn(m.content.model().types, collection))
        throw new Error(`migrations.upgrade:${collection}: the content model has no type "${collection}"`);
      const modelled = Object.keys(m.content.model().types[collection]?.fields ?? {});
      return async (ctx: Context) => {
        const id = ctx.params.id;
        if (!id) return ctx.fail("VALIDATION", "missing id");
        const revisionId = ctx.revisionParent;
        if (revisionId === undefined)
          throw new Error(
            `migrations.upgrade:${collection}: no revisionParent (boot's dataflow check already proved a preceding step writes it)`,
          );
        const revision = await revisions.read(collection, id, revisionId);
        if (isErr(revision)) return ctx.fail(revision.error);
        if (revision.value === null)
          return ctx.fail("NOT_FOUND", `migrations: no revision "${revisionId}" of ${collection}/${id}`);
        const { keptFields: kept, body } = ctx;
        const recorded = Object.entries(revision.value.snapshot ?? {}).filter(
          ([field]) => isKept(kept, field) && modelled.includes(field),
        );
        const upgraded = await m.upgrade(
          collection,
          id,
          { ...Object.fromEntries(recorded), ...body },
          revision.value.createdAt,
        );
        if (isErr(upgraded)) return ctx.fail(upgraded.error);
        const fields = {
          ...withoutKept(kept, upgraded.value),
          ...(upgraded.value.locale === undefined ? {} : { locale: upgraded.value.locale }),
        };
        return ok({ ...ctx, body: fields, payload: fields });
      };
    }),
  }),

  describe: () => ({
    list: {
      effect: "read",
      summary: "Applied migrations (ledger, oldest first) and still-pending migrations (config order)",
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          applied: { type: "array", items: LEDGER_SCHEMA },
          pending: { type: "array", items: PENDING_SCHEMA },
        },
        required: ["applied", "pending"],
      },
    },
    apply: {
      effect: "write",
      summary: "Apply every pending migration; body.dry === true reports the changes without writing",
      reads: [],
      writes: ["result"],
      input: { type: "object", properties: { dry: { type: "boolean" } }, additionalProperties: false },
      output: { oneOf: [DRY_SCHEMA, APPLIED_SCHEMA] },
      errors: {
        409: "another apply() is already running",
        500: "a migration failed (message names the migration, document and locale)",
      },
    },
    upgrade: (collection: string) => ({
      effect: "read" as const,
      summary: `Run the ${collection} revision a restore put into the body through every migration of ${collection} applied since that revision was recorded, in config order, and write the result to body and payload`,
      reads: ["params.id", "body", "revisionParent"],
      writes: ["body", "payload"],
      errors: {
        400: "missing id",
        404: "no such revision",
        500: "a migration failed (message names the migration, document and locale)",
      },
    }),
  }),
});
