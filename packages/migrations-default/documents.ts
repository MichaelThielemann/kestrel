import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content, ContentDocument, ContentError } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import { customFailure, err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { deepEqual } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { MARKUP_FIXES, MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { migrationFailed } from "@michaelthielemann/kestrel-contracts/helpers/migrations";
import type { Migration, MigrationContext, MigrationsError } from "@michaelthielemann/kestrel-contracts/migrations";
import type { Validate } from "@michaelthielemann/kestrel-contracts/validate";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Err } from "@michaelthielemann/kestrel/result";
import { openedGaps, type FieldProblem, type LiveRule } from "./gaps.ts";

const TRIES_PER_DOCUMENT = 5;

export interface Rewritten {
  updatedAt: number;
  locales: readonly (string | undefined)[];
}

/** One pass of a migration over its collection. */
export interface Run {
  migration: Migration;
  dry: boolean;
  localizedFields: string[];
  rewritten: Map<string, Rewritten>;
  onWritten: (patch: Record<string, unknown>) => void;
  changedEarlier?: Set<string>;
}

export function causeOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export function fromContent(error: ContentError): MigrationsError {
  if (error.code !== "TRANSIENT")
    throw new Error(`migrations: unexpected content@1 error ${error.code}: ${error.message}`);
  return boundaryCast<MigrationsError>(error, "host");
}

export function upOf(migration: Migration, context: MigrationContext): ReturnType<Migration["up"]> {
  const next = migration.up(context);
  if (!(next instanceof Promise)) return next;
  next.catch(() => undefined);
  throw new Error(
    "up returned a promise, which no run waits for; return the document itself from a function that is not async",
  );
}

const META_KEYS = new Set(["id", "createdAt", "updatedAt", "_translations", "_locales", "_locale", "_links"]);

export function toPatch(
  next: ContentDocument | Record<string, unknown>,
  current: ContentDocument,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next)) {
    if (META_KEYS.has(key)) continue;
    if (!deepEqual(value, (current as Record<string, unknown>)[key])) out[key] = value;
  }
  return out;
}

export function localizedFieldsOf(content: Content, collection: string): string[] {
  const fields = content.model().types[collection]?.fields ?? {};
  return Object.entries(fields)
    .filter(([, def]) => typeof def !== "string" && def.localized === true)
    .map(([field]) => field);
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

export function failedOn(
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

/** What {@link documentMigrator} reads and writes through. */
export interface MigratorDeps {
  content: Content;
  contentLocales?: ContentLocales;
  completeness?: Completeness;
  validate?: Validate;
  liveRules: ReadonlyMap<string, Exclude<LiveRule, false>>;
}

/** Migrates one document of a run in each of its languages, whatever is saved in it meanwhile, and answers whether it changed. */
export function documentMigrator(
  deps: MigratorDeps,
): (run: Run, id: string) => Promise<Result<boolean, MigrationsError>> {
  const { content, contentLocales, completeness, validate, liveRules } = deps;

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

  return applyTo;
}
