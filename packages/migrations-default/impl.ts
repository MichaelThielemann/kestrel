import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content, ContentDocument, ContentError } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import { customFailure, err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { MARKUP_FIXES, MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { migrationFailed } from "@michaelthielemann/kestrel-contracts/helpers/migrations";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type {
  ApplyResult,
  LedgerEntry,
  Migration,
  MigrationContext,
  Migrations,
  MigrationsError,
  PendingMigration,
} from "@michaelthielemann/kestrel-contracts/migrations";
import type { Document, Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Validate } from "@michaelthielemann/kestrel-contracts/validate";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { KestrelBootError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Err } from "@michaelthielemann/kestrel/result";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { assertLiveRules, openedGaps, type FieldProblem, type LiveRule } from "./gaps.ts";

export const LEDGER = "content_migrations";

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface Config {
  migrations: Migration[];
  chunk: number;
  /** Per collection when a document is live; a migration may not open a gap in a live one. A collection with `false` is judged as little as one without an entry. */
  liveWhen?: Record<string, LiveRule>;
}

/** A `richtext` field a migration writes. Its HTML is stored as `up` returned it: only a pipeline runs a step that cleans it. */
export interface UncleanedField {
  migration: string;
  collection: string;
  field: string;
  /** What is wrong and why. */
  message: string;
  /** What to do about it. */
  hint: string;
}

/** The result of `apply`, with the `richtext` fields the run wrote or, in a dry run, would write; left out when there are none. */
export type AppliedMigrations = ApplyResult & { uncleaned?: UncleanedField[] };

export interface MigrationsDefault extends Migrations {
  apply(options?: { dry?: boolean }): Promise<Result<AppliedMigrations, MigrationsError>>;
  /** Runs the mode of the config and answers the `richtext` fields it wrote. */
  runBoot(mode: "apply" | "check" | "off"): Promise<UncleanedField[]>;
  /**
   * Runs the fields of a snapshot of `collection`/`documentId`, recorded at `since`, through every migration of the
   * collection that the ledger lists as applied at or after `since`, in config order. Each `up` sees the fields with
   * `id`, the stored document's `createdAt` and `since` as `updatedAt`. A `locale` key stays as it is; `id`,
   * timestamps and `_`-prefixed keys an `up` returns are left out.
   */
  upgrade(
    collection: string,
    documentId: string,
    fields: Record<string, unknown>,
    since: number,
  ): Promise<Result<Record<string, unknown>, MigrationsError>>;
}

interface LedgerRow extends Document {
  appliedAt: number;
  documents: number;
  durationMs: number;
}

function causeOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function fromContent(error: ContentError): MigrationsError {
  if (error.code !== "TRANSIENT")
    throw new Error(`migrations: unexpected content@1 error ${error.code}: ${error.message}`);
  return boundaryCast<MigrationsError>(error, "host");
}

function fromPersistence(error: PersistenceError | KestrelError<"VALIDATION">): MigrationsError {
  if (error.code === "NOT_FOUND" || error.code === "VALIDATION")
    throw new Error(`migrations: unexpected persistence@2 error ${error.code}: ${error.message}`);
  return boundaryCast<MigrationsError>(error, "host");
}

const META_KEYS = new Set(["id", "createdAt", "updatedAt", "_translations", "_locales", "_locale", "_links"]);

function toPatch(next: ContentDocument | Record<string, unknown>, current: ContentDocument): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    if (META_KEYS.has(key)) continue;
    if (!deepEqual(value, (current as Record<string, unknown>)[key])) out[key] = value;
  }
  return out;
}

function localizedFieldsOf(content: Content, collection: string): string[] {
  const fields = content.model().types[collection]?.fields ?? {};
  return Object.entries(fields)
    .filter(([, def]) => typeof def !== "string" && def.localized === true)
    .map(([field]) => field);
}

function richtextFieldsOf(content: Content, collection: string): string[] {
  const fields = content.model().types[collection]?.fields ?? {};
  return Object.entries(fields).flatMap(([field, definition]) =>
    contentFieldDefinition(definition).type === "richtext" ? [field] : [],
  );
}

function uncleanedField({ id, collection }: Migration, field: string): UncleanedField {
  return {
    migration: id,
    collection,
    field,
    message: `migration "${id}" writes the richtext field "${field}" of "${collection}", which is not cleaned, so a script in the HTML it returns is stored`,
    hint: "list the stored HTML that cleaning would change with: kestrel upgrade data --db <copy of the database>",
  };
}

function hasOwnData(doc: ContentDocument, localizedFields: string[]): boolean {
  return localizedFields.some((field) => doc[field] !== null && doc[field] !== undefined);
}

async function localesFor(
  { content, contentLocales }: { content: Content; contentLocales?: ContentLocales },
  collection: string,
  docId: string,
  modelLocales: string[],
  localizedFields: string[],
): Promise<Result<(string | undefined)[], MigrationsError>> {
  if (modelLocales.length === 0 || localizedFields.length === 0) return ok([undefined]);
  const stored = contentLocales === undefined ? ok([]) : await contentLocales.storedLocales(collection, docId);
  if (isErr(stored)) return err(fromContent(stored.error));
  const withData: string[] = [];
  for (const locale of modelLocales) {
    const current = await content.get(collection, docId, { locale });
    if (isErr(current)) return err(fromContent(current.error));
    if (
      current.value !== null &&
      (stored.value?.includes(locale) === true || hasOwnData(current.value, localizedFields))
    )
      withData.push(locale);
  }
  return ok(withData.length > 0 ? withData : [undefined]);
}

function validatePatch(collection: string, validate: Validate, patch: Record<string, unknown>): FieldProblem[] {
  const targets = new Set(validate.targets());
  const problems: FieldProblem[] = [];
  for (const [field, value] of Object.entries(patch)) {
    if (value === null) continue;
    const target = `${collection}.${field}`;
    if (!targets.has(target)) continue;
    const result = validate.check(target, value);
    if (!result.ok)
      for (const problem of result.problems) problems.push({ field, path: problem.path, message: problem.message });
  }
  return problems;
}

function failedOn(
  migration: Migration,
  docId: string,
  locale: string | undefined,
  cause: string,
  problems?: FieldProblem[],
  hint?: string,
): Err<MigrationsError> {
  const details: { migration: string; document: string; locale?: string; problems?: unknown } = {
    migration: migration.id,
    document: docId,
  };
  if (locale !== undefined) details.locale = locale;
  if (problems !== undefined) details.problems = problems;
  const where = `${migration.collection}/${docId}${locale === undefined ? "" : ` locale ${locale}`}`;
  const message = `migrations: "${migration.id}" failed on ${where}: ${cause}`;
  return err(
    hint === undefined
      ? migrationFailed(message, details)
      : customFailure("MIGRATION_FAILED", 500, message, { details, hint }),
  );
}

export async function createMigrations(
  config: Config,
  deps: {
    content: Content;
    contentLocales?: ContentLocales;
    db: Persistence;
    events: Events;
    completeness?: Completeness;
    validate?: Validate;
    logger: Logger;
    now?: () => number;
  },
): Promise<MigrationsDefault> {
  const { content, contentLocales, db, events, completeness, validate, logger } = deps;
  const now = deps.now ?? Date.now;

  const seen = new Set<string>();
  const types = content.model().types;
  for (const migration of config.migrations) {
    if (!ID_RE.test(migration.id))
      throw new Error(`migrations: invalid id "${migration.id}"; must match ${ID_RE.source}`);
    if (seen.has(migration.id)) throw new Error(`migrations: duplicate id "${migration.id}"`);
    seen.add(migration.id);
    if (!types[migration.collection])
      throw new Error(`migrations: migration "${migration.id}" names unknown collection "${migration.collection}"`);
  }

  const liveWhen = config.liveWhen ?? {};
  assertLiveRules(content.model(), liveWhen);
  const liveRules = new Map(
    Object.entries(liveWhen).flatMap(([collection, rule]) => (rule === false ? [] : [[collection, rule] as const])),
  );

  const ledger = await db.ensureCollection(LEDGER, { appliedAt: "number", documents: "number", durationMs: "number" });
  if (isErr(ledger))
    throw new Error(`migrations: the ledger collection could not be prepared: ${ledger.error.message}`);

  let busy = false;

  async function ledgerRows(): Promise<Result<LedgerEntry[], MigrationsError>> {
    const rows: LedgerEntry[] = [];
    const walked = await eachPage<LedgerRow>(db, LEDGER, { pageSize: 500 }, (page) => {
      for (const row of page)
        rows.push({ id: row.id, appliedAt: row.appliedAt, documents: row.documents, durationMs: row.durationMs });
      return ok();
    });
    return isErr(walked) ? err(fromPersistence(walked.error)) : ok(rows);
  }

  async function applyOne(
    migration: Migration,
    dry: boolean,
    onRichtext: (field: string) => void,
    changedEarlier?: Set<string>,
  ): Promise<Result<{ id: string; documents: number; durationMs: number }, MigrationsError>> {
    const start = now();
    const richtext = richtextFieldsOf(content, migration.collection);
    const modelLocales = content.model().locales ?? [];
    const localizedFields = localizedFieldsOf(content, migration.collection);
    let cursor: string | undefined;
    let changedDocuments = 0;
    const changed: string[] = [];
    for (;;) {
      const filter = cursor === undefined ? {} : { id: { gt: cursor } };
      const page = await content.list(migration.collection, filter, { sort: { id: "asc" }, limit: config.chunk });
      if (isErr(page)) return err(fromContent(page.error));
      const items = page.value.items;
      if (items.length === 0) break;
      for (const doc of items) {
        let docChanged = false;
        const carried: Record<string, unknown> = {};
        const locales = await localesFor(deps, migration.collection, doc.id, modelLocales, localizedFields);
        if (isErr(locales)) return locales;
        for (const locale of locales.value) {
          const stored = await content.get(migration.collection, doc.id, locale === undefined ? {} : { locale });
          if (isErr(stored)) return err(fromContent(stored.error));
          if (stored.value === null) continue;
          const current: ContentDocument = { ...stored.value, ...carried };
          const ctx: MigrationContext = locale === undefined ? { document: current } : { document: current, locale };
          let next: ContentDocument | Record<string, unknown> | null;
          try {
            next = migration.up(ctx);
          } catch (error) {
            return failedOn(migration, doc.id, locale, causeOf(error));
          }
          if (next === null) continue;
          const patch = toPatch(next, current);
          if (Object.keys(patch).length === 0) continue;
          const problems = validate ? validatePatch(migration.collection, validate, patch) : [];
          if (problems.length > 0)
            return failedOn(
              migration,
              doc.id,
              locale,
              problems.map((p) => `${p.field} ${p.path} ${p.message}`).join("; "),
              problems,
            );
          if (!dry || !changedEarlier?.has(`${migration.collection}/${doc.id}`)) {
            const rule = liveRules.get(migration.collection);
            if (dry || rule !== undefined) {
              const checked = content.validate(
                migration.collection,
                patch,
                "update",
                locale === undefined ? {} : { locale },
              );
              if (dry && !checked.ok)
                return failedOn(
                  migration,
                  doc.id,
                  locale,
                  `${migration.collection}: ${checked.errors.map((e) => `${e.field} ${e.message}`).join("; ")}`,
                );
              if (checked.ok && rule !== undefined) {
                let opened: Awaited<ReturnType<typeof openedGaps>>;
                try {
                  opened = await openedGaps(content, completeness, {
                    migration,
                    rule,
                    documentId: doc.id,
                    locale,
                    current,
                    patch,
                    carried,
                  });
                } catch (thrown) {
                  if (!(thrown instanceof MarkupRefused)) throw thrown;
                  const { path, message } = thrown;
                  return failedOn(
                    migration,
                    doc.id,
                    locale,
                    `the HTML at ${path} ${message}`,
                    [{ field: path.split("/")[1] ?? "", path, message }],
                    MARKUP_FIXES[thrown.reason],
                  );
                }
                if (isErr(opened)) return err(fromContent(opened.error));
                if (opened.value !== null) {
                  const places = opened.value.problems.map((problem) => problem.path.slice(1)).join(", ");
                  return failedOn(
                    migration,
                    doc.id,
                    opened.value.locale,
                    `it leaves required places of a live document empty: ${places}`,
                    opened.value.problems,
                    "return a value for these places from up, or take the document offline in it",
                  );
                }
              }
            }
          }
          if (!dry) {
            const options = locale === undefined ? {} : { locale };
            const updated =
              contentLocales === undefined
                ? await content.update(migration.collection, doc.id, patch, options)
                : await contentLocales.amend(migration.collection, doc.id, patch, options);
            if (isErr(updated)) {
              if (updated.error.code === "TRANSIENT") return err(fromContent(updated.error));
              return failedOn(migration, doc.id, locale, updated.error.message);
            }
          }
          if (dry) {
            for (const [field, value] of Object.entries(patch)) {
              if (value !== undefined && !localizedFields.includes(field)) carried[field] = value;
            }
          }
          for (const field of richtext) if (typeof patch[field] === "string" && patch[field] !== "") onRichtext(field);
          docChanged = true;
        }
        if (docChanged) {
          changedDocuments += 1;
          changed.push(`${migration.collection}/${doc.id}`);
        }
      }
      cursor = items[items.length - 1]!.id;
      if (items.length < config.chunk) break;
    }
    for (const key of changed) changedEarlier?.add(key);
    return ok({ id: migration.id, documents: changedDocuments, durationMs: now() - start });
  }

  async function list(): Promise<Result<{ applied: LedgerEntry[]; pending: PendingMigration[] }, MigrationsError>> {
    const rows = await ledgerRows();
    if (isErr(rows)) return rows;
    const applied = [...rows.value].sort((a, b) => a.appliedAt - b.appliedAt || a.id.localeCompare(b.id));
    const appliedIds = new Set(rows.value.map((row) => row.id));
    const pending = config.migrations
      .filter((migration) => !appliedIds.has(migration.id))
      .map((migration) => ({ id: migration.id, collection: migration.collection }));
    return ok({ applied, pending });
  }

  async function check(): Promise<Result<PendingMigration[], MigrationsError>> {
    const listed = await list();
    if (isErr(listed)) return listed;
    return ok(listed.value.pending);
  }

  async function apply(options?: { dry?: boolean }): Promise<Result<AppliedMigrations, MigrationsError>> {
    if (busy) return err(failure("CONFLICT", "migrations: apply is running"));
    busy = true;
    try {
      const dry = options?.dry === true;
      const rows = await ledgerRows();
      if (isErr(rows)) return rows;
      const appliedIds = new Set(rows.value.map((row) => row.id));
      const pendingMigrations = config.migrations.filter((migration) => !appliedIds.has(migration.id));
      const uncleaned: UncleanedField[] = [];
      const noteUncleaned =
        (migration: Migration) =>
        (field: string): void => {
          if (!uncleaned.some((known) => known.migration === migration.id && known.field === field))
            uncleaned.push(uncleanedField(migration, field));
        };
      const withUncleaned = (result: ApplyResult): AppliedMigrations =>
        uncleaned.length === 0 ? result : { ...result, uncleaned };

      if (dry) {
        const changes: { id: string; documents: number }[] = [];
        const changedEarlier = new Set<string>();
        for (const migration of pendingMigrations) {
          const result = await applyOne(migration, true, noteUncleaned(migration), changedEarlier);
          if (isErr(result)) return result;
          changes.push({ id: result.value.id, documents: result.value.documents });
        }
        return ok(withUncleaned({ dry: true, changes }));
      }

      const appliedEntries: LedgerEntry[] = [];
      const emitApplied = async (): Promise<void> => {
        if (appliedEntries.length === 0) return;
        try {
          await events.emit("migrations.applied", {
            migrations: appliedEntries.map((entry) => entry.id),
            documents: appliedEntries.reduce((sum, entry) => sum + entry.documents, 0),
          });
        } catch (error) {
          logger.error("migrations: a migrations.applied listener failed", { error: causeOf(error) });
        }
      };
      const stopApplying = async (): Promise<void> => {
        for (const { message, hint } of uncleaned) logger.warn?.(`migrations: ${message}; ${hint}`);
        await emitApplied();
      };

      for (const migration of pendingMigrations) {
        const result = await applyOne(migration, false, noteUncleaned(migration));
        if (isErr(result)) {
          await stopApplying();
          return result;
        }
        const entry: LedgerEntry = {
          id: migration.id,
          appliedAt: now(),
          documents: result.value.documents,
          durationMs: result.value.durationMs,
        };
        const stored = await db.createOne<LedgerRow>(LEDGER, {
          id: entry.id,
          appliedAt: entry.appliedAt,
          documents: entry.documents,
          durationMs: entry.durationMs,
        });
        if (isErr(stored)) {
          await stopApplying();
          return err(fromPersistence(stored.error));
        }
        appliedEntries.push(entry);
        logger.info(`migrations: applied "${migration.id}"`, {
          collection: migration.collection,
          documents: result.value.documents,
          durationMs: result.value.durationMs,
        });
      }
      await emitApplied();
      return ok(withUncleaned({ applied: appliedEntries }));
    } finally {
      busy = false;
    }
  }

  async function runBoot(mode: "apply" | "check" | "off"): Promise<UncleanedField[]> {
    if (mode === "off") return [];
    if (mode === "check") {
      const pending = await check();
      if (isErr(pending)) throw new Error(pending.error.message);
      if (pending.value.length === 0) return [];
      const names = pending.value.map((p) => `${p.id} (${p.collection})`).join(", ");
      throw new KestrelBootError(
        "migrations/default",
        `migrations: ${pending.value.length} pending migration(s): ${names} — set mode "apply" to run them`,
        "pending-migrations",
      );
    }
    const applied = await apply();
    if (isErr(applied)) throw new Error(applied.error.message);
    return applied.value.uncleaned ?? [];
  }

  async function upgrade(
    collection: string,
    documentId: string,
    fields: Record<string, unknown>,
    since: number,
  ): Promise<Result<Record<string, unknown>, MigrationsError>> {
    const rows = await ledgerRows();
    if (isErr(rows)) return rows;
    const appliedAt = new Map(rows.value.map((row) => [row.id, row.appliedAt]));
    const due = config.migrations.filter(
      (migration) => migration.collection === collection && (appliedAt.get(migration.id) ?? -Infinity) >= since,
    );
    if (due.length === 0) return ok(fields);
    const locale =
      typeof fields.locale === "string" && localizedFieldsOf(content, collection).length > 0
        ? fields.locale
        : undefined;
    const stored = await content.get(collection, documentId);
    if (isErr(stored)) return err(fromContent(stored.error));
    const document = Object.fromEntries(Object.entries(fields).filter(([key]) => key !== "locale"));
    let current: ContentDocument = {
      ...document,
      id: documentId,
      createdAt: stored.value?.createdAt ?? since,
      updatedAt: since,
    };
    const changed: Record<string, unknown> = {};
    for (const migration of due) {
      let next: ContentDocument | Record<string, unknown> | null;
      try {
        next = migration.up(locale === undefined ? { document: current } : { document: current, locale });
      } catch (error) {
        return failedOn(migration, documentId, locale, causeOf(error));
      }
      if (next === null) continue;
      const patch = toPatch(next, current);
      delete patch.locale;
      Object.assign(changed, patch);
      current = { ...current, ...patch };
    }
    return ok({ ...fields, ...changed });
  }

  return { list, check, apply, runBoot, upgrade };
}
