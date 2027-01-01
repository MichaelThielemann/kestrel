import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type {
  ApplyResult,
  LedgerEntry,
  Migration,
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
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import {
  causeOf,
  documentMigrator,
  failedOn,
  fromContent,
  localizedFieldsOf,
  toPatch,
  upOf,
  type Rewritten,
  type Run,
} from "./documents.ts";
import { assertLiveRules, type LiveRule } from "./gaps.ts";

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
  /** Runs the mode of the config and answers the `richtext` fields it wrote. In each mode it raises `migrations.applied` for what was applied without it, except in a local start. */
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
  announced: boolean | null;
}

const byAppliedAt = (a: LedgerEntry, b: LedgerEntry): number => a.appliedAt - b.appliedAt || a.id.localeCompare(b.id);

const owedOf = (rows: readonly LedgerRow[]): LedgerRow[] =>
  rows.filter((row) => row.announced === false).sort(byAppliedAt);

const entryOf = ({ id, appliedAt, documents, durationMs }: LedgerRow): LedgerEntry => ({
  id,
  appliedAt,
  documents,
  durationMs,
});

function fromPersistence(error: PersistenceError | KestrelError<"VALIDATION">): MigrationsError {
  if (error.code === "NOT_FOUND" || error.code === "VALIDATION")
    throw new Error(`migrations: unexpected persistence@2 error ${error.code}: ${error.message}`);
  return boundaryCast<MigrationsError>(error, "host");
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
    /** Whether the process runs on a copy of the data: it raises no event and leaves each one to the next start of the deployed app. */
    localStart?: boolean;
  },
): Promise<MigrationsDefault> {
  const { content, db, events, logger } = deps;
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

  const applyTo = documentMigrator({ ...deps, liveRules });

  const ledger = await db.ensureCollection(LEDGER, {
    appliedAt: "number",
    documents: "number",
    durationMs: "number",
    announced: "boolean",
  });
  if (isErr(ledger))
    throw new Error(`migrations: the ledger collection could not be prepared: ${ledger.error.message}`);

  let busy = false;
  let unfinished: { migration: string; rewritten: Map<string, Rewritten> } | undefined;

  async function ledgerRows(): Promise<Result<LedgerRow[], MigrationsError>> {
    const rows: LedgerRow[] = [];
    const walked = await eachPage<LedgerRow>(db, LEDGER, { pageSize: 500 }, (page) => {
      rows.push(...page);
      return ok();
    });
    return isErr(walked) ? err(fromPersistence(walked.error)) : ok(rows);
  }

  async function announce(entries: readonly LedgerEntry[]): Promise<void> {
    if (deps.localStart === true || entries.length === 0) return;
    const ids = entries.map((entry) => entry.id);
    const again = "it is raised again by the next start and by the next migrations.apply";
    try {
      await events.emit("migrations.applied", {
        migrations: ids,
        documents: entries.reduce((sum, entry) => sum + entry.documents, 0),
      });
    } catch (error) {
      logger.error(`migrations: migrations.applied could not be raised, or a listener of it failed; ${again}`, {
        migrations: ids,
        ...errorData(error),
      });
      return;
    }
    const noted = await db.updateMany<LedgerRow>(LEDGER, { id: { in: ids }, announced: false }, { announced: true });
    if (isErr(noted))
      logger.error(`migrations: migrations.applied was raised and could not be noted as raised; ${again}`, {
        migrations: ids,
        ...errorData(noted.error),
      });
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
    const applied = rows.value.map(entryOf).sort(byAppliedAt);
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
      const owed = owedOf(rows.value);
      const stopApplying = async (): Promise<void> => {
        for (const { message, hint } of uncleaned) logger.warn?.(`migrations: ${message}; ${hint}`);
        await announce([...owed, ...appliedEntries]);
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
          announced: false,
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
      await announce([...owed, ...appliedEntries]);
      return ok(withUncleaned({ applied: appliedEntries }));
    } finally {
      busy = false;
    }
  }

  async function runBoot(mode: "apply" | "check" | "off"): Promise<UncleanedField[]> {
    if (mode === "off") {
      const rows = await ledgerRows();
      if (isErr(rows)) throw new Error(rows.error.message);
      await announce(owedOf(rows.value));
      return [];
    }
    if (mode === "check") {
      const pending = await check();
      if (isErr(pending)) throw new Error(pending.error.message);
      const names = pending.value.map((p) => `${p.id} (${p.collection})`).join(", ");
      if (pending.value.length > 0)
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
