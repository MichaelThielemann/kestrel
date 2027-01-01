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
import type {
  Document,
  Filter,
  Persistence,
  PersistenceError,
} from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Validate } from "@michaelthielemann/kestrel-contracts/validate";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { KestrelBootError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Err } from "@michaelthielemann/kestrel/result";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { assertLiveRules, openedGaps, type FieldProblem, type LiveRule } from "./gaps.ts";

export const LEDGER = "content_migrations";

const TRIES_PER_DOCUMENT = 5;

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

interface Rewritten {
  updatedAt: number;
  locales: readonly (string | undefined)[];
}

interface Run {
  migration: Migration;
  dry: boolean;
  localizedFields: string[];
  rewritten: Map<string, Rewritten>;
  onWritten: (patch: Record<string, unknown>) => void;
  changedEarlier?: Set<string>;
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

function upOf(migration: Migration, context: MigrationContext): ReturnType<Migration["up"]> {
  const next = migration.up(context);
  if (!(next instanceof Promise)) return next;
  next.catch(() => undefined);
  throw new Error(
    "up returned a promise, which no run waits for; return the document itself from a function that is not async",
  );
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
  { problems, hint, reason }: { problems?: FieldProblem[]; hint?: string; reason?: string } = {},
): Err<MigrationsError> {
  const details: { migration: string; document: string; locale?: string; reason?: string; problems?: unknown } = {
    migration: migration.id,
    document: docId,
  };
  if (locale !== undefined) details.locale = locale;
  if (reason !== undefined) details.reason = reason;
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
  let unfinished: { migration: string; rewritten: Map<string, Rewritten> } | undefined;

  async function ledgerRows(): Promise<Result<LedgerEntry[], MigrationsError>> {
    const rows: LedgerEntry[] = [];
    const walked = await eachPage<LedgerRow>(db, LEDGER, { pageSize: 500 }, (page) => {
      for (const row of page)
        rows.push({ id: row.id, appliedAt: row.appliedAt, documents: row.documents, durationMs: row.durationMs });
      return ok();
    });
    return isErr(walked) ? err(fromPersistence(walked.error)) : ok(rows);
  }

  async function patchOf(
    { migration, dry, changedEarlier }: Run,
    current: ContentDocument,
    locale: string | undefined,
    carried: Readonly<Record<string, unknown>>,
  ): Promise<Result<Record<string, unknown> | null, MigrationsError>> {
    const { collection } = migration;
    const documentId = current.id;
    let next: ContentDocument | Record<string, unknown> | null;
    try {
      next = upOf(migration, locale === undefined ? { document: current } : { document: current, locale });
    } catch (error) {
      return failedOn(migration, documentId, locale, causeOf(error));
    }
    if (next === null) return ok(null);
    const patch = toPatch(next, current);
    if (Object.keys(patch).length === 0) return ok(null);
    const problems = validate ? validatePatch(collection, validate, patch) : [];
    if (problems.length > 0) {
      const cause = problems.map((p) => `${p.field} ${p.path} ${p.message}`).join("; ");
      return failedOn(migration, documentId, locale, cause, { problems });
    }
    const rule = liveRules.get(collection);
    if (dry ? changedEarlier?.has(`${collection}/${documentId}`) : rule === undefined) return ok(patch);
    const checked = content.validate(collection, patch, "update", locale === undefined ? {} : { locale });
    if (dry && !checked.ok) {
      const cause = `${collection}: ${checked.errors.map((e) => `${e.field} ${e.message}`).join("; ")}`;
      return failedOn(migration, documentId, locale, cause);
    }
    if (!checked.ok || rule === undefined) return ok(patch);
    let opened: Awaited<ReturnType<typeof openedGaps>>;
    try {
      const write = { migration, rule, documentId, locale, current, patch, carried };
      opened = await openedGaps(content, completeness, write);
    } catch (thrown) {
      if (!(thrown instanceof MarkupRefused)) throw thrown;
      const { path, message } = thrown;
      return failedOn(migration, documentId, locale, `the HTML at ${path} ${message}`, {
        problems: [{ field: path.split("/")[1] ?? "", path, message }],
        hint: MARKUP_FIXES[thrown.reason],
      });
    }
    if (isErr(opened)) return err(fromContent(opened.error));
    if (opened.value === null) return ok(patch);
    const { locale: live, problems: gaps } = opened.value;
    const places = gaps.map((problem) => problem.path.slice(1)).join(", ");
    return failedOn(migration, documentId, live, `it leaves required places of a live document empty: ${places}`, {
      problems: gaps,
      hint: "return a value for these places from up, or take the document offline in it",
    });
  }

  async function write(
    migration: Migration,
    { id, updatedAt }: ContentDocument,
    locale: string | undefined,
    patch: Record<string, unknown>,
  ): Promise<Result<number, MigrationsError>> {
    const options = locale === undefined ? {} : { locale };
    const written =
      contentLocales === undefined
        ? await content.update(migration.collection, id, patch, options)
        : await contentLocales.amend(migration.collection, id, patch, { ...options, expectedUpdatedAt: updatedAt });
    if (!isErr(written)) return ok(written.value.updatedAt);
    if (written.error.code === "TRANSIENT") return err(fromContent(written.error));
    return failedOn(migration, id, locale, written.error.message);
  }

  async function applyTo(run: Run, id: string): Promise<Result<boolean, MigrationsError>> {
    const { migration, dry, localizedFields, rewritten } = run;
    const { collection } = migration;
    const found = await content.get(collection, id);
    if (isErr(found)) return err(fromContent(found.error));
    if (found.value === null) return ok(false);
    let version = found.value.updatedAt;
    const readLocales = () => localesFor(deps, collection, id, content.model().locales ?? [], localizedFields);
    let carried: Record<string, unknown> = {};
    const earlier = rewritten.get(id);
    const done = new Set<string | undefined>(earlier?.updatedAt === version ? earlier.locales : []);
    let locales = await readLocales();
    let refused: { locale: string | undefined; document: Record<string, unknown> } | undefined;
    let tries = 0;
    let changed = false;
    for (;;) {
      if (isErr(locales)) return locales;
      const open = locales.value.filter((candidate) => !done.has(candidate));
      const locale = open[0];
      if (open.length === 0 || (locale === undefined && done.size > 0)) return ok(changed);
      const read = () => content.get(collection, id, locale === undefined ? {} : { locale });
      const stored = await read();
      if (isErr(stored)) return err(fromContent(stored.error));
      if (stored.value === null) return ok(changed);
      if (stored.value.updatedAt !== version) {
        tries += 1;
        if (tries === TRIES_PER_DOCUMENT)
          return failedOn(
            migration,
            id,
            locale,
            `the document was saved ${TRIES_PER_DOCUMENT} times while it was migrated`,
            {
              reason: "document-changing",
              hint: "apply the migrations again while nothing else saves this document",
            },
          );
        version = stored.value.updatedAt;
        done.clear();
        carried = {};
        locales = await readLocales();
        if (isErr(locales) || !locales.value.includes(locale)) continue;
      }
      const current: ContentDocument = { ...stored.value, ...carried };
      if (
        refused !== undefined &&
        refused.locale === locale &&
        Object.keys(toPatch(refused.document, current)).length === 0
      ) {
        done.add(locale);
        continue;
      }

      const judged = await patchOf(run, current, locale, carried);
      const patch = isErr(judged) ? null : judged.value;
      const written = isErr(judged)
        ? judged
        : patch === null || dry
          ? ok(version)
          : await write(migration, current, locale, patch);
      if (isErr(written)) {
        if (written.error.code !== "MIGRATION_FAILED") return written;
        const latest = await read();
        if (isErr(latest)) return err(fromContent(latest.error));
        if (latest.value === null) return ok(changed);
        if (latest.value.updatedAt === current.updatedAt) return written;
        refused = patch === null ? undefined : { locale, document: { ...current, ...patch } };
        continue;
      }
      done.add(locale);
      if (patch === null) continue;
      changed = true;
      if (dry) {
        for (const [field, value] of Object.entries(patch))
          if (value !== undefined && !localizedFields.includes(field)) carried[field] = value;
      } else {
        version = written.value;
        rewritten.set(id, { updatedAt: version, locales: [...done] });
      }
      run.onWritten(patch);
    }
  }

  async function applyOne(
    migration: Migration,
    dry: boolean,
    onRichtext: (field: string) => void,
    changedEarlier?: Set<string>,
  ): Promise<Result<{ id: string; documents: number; durationMs: number }, MigrationsError>> {
    const start = now();
    const { collection } = migration;
    const richtext = richtextFieldsOf(content, collection);
    const rewritten = unfinished?.migration === migration.id ? unfinished.rewritten : new Map<string, Rewritten>();
    if (!dry) unfinished = { migration: migration.id, rewritten };
    const run: Run = {
      migration,
      dry,
      localizedFields: localizedFieldsOf(content, collection),
      rewritten,
      onWritten: (patch) => {
        for (const field of richtext) if (typeof patch[field] === "string" && patch[field] !== "") onRichtext(field);
      },
      ...(changedEarlier === undefined ? {} : { changedEarlier }),
    };
    const changed = new Set<string>();
    const createdSince = new Map<string, number>();
    const walk = async (filter: Filter, until = Infinity): Promise<Result<number, MigrationsError>> => {
      let cursor: string | undefined;
      let visited = 0;
      for (;;) {
        const from = cursor === undefined ? filter : { ...filter, id: { gt: cursor } };
        const page = await content.list(collection, from, { sort: { id: "asc" }, limit: config.chunk });
        if (isErr(page)) return err(fromContent(page.error));
        const { items } = page.value;
        for (const { id, createdAt } of items) {
          if (createdAt > until || createdSince.get(id) === createdAt) continue;
          if (createdAt >= start) createdSince.set(id, createdAt);
          visited += 1;
          const applied = await applyTo(run, id);
          if (isErr(applied)) return applied;
          if (applied.value) changed.add(`${collection}/${id}`);
        }
        cursor = items.at(-1)?.id;
        if (items.length < config.chunk) return ok(visited);
      }
    };
    let walked = await walk({});
    const until = now();
    while (!dry && !isErr(walked) && walked.value > 0) walked = await walk({ createdAt: { gte: start } }, until);
    if (isErr(walked)) return walked;
    for (const key of changed) changedEarlier?.add(key);
    return ok({ id: migration.id, documents: changed.size, durationMs: now() - start });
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
        unfinished = undefined;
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
    if (isErr(applied)) {
      const { message, hint } = applied.error;
      throw new Error(hint === undefined ? message : `${message}; ${hint}`);
    }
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
        next = upOf(migration, locale === undefined ? { document: current } : { document: current, locale });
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
