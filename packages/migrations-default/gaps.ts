import type { Completeness, Gaps } from "@michaelthielemann/kestrel-contracts/completeness";
import type {
  Content,
  ContentDocument,
  ContentError,
  ContentModel,
} from "@michaelthielemann/kestrel-contracts/content";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { documentGaps, type GapRules } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { Migration, MigrationContext } from "@michaelthielemann/kestrel-contracts/migrations";

/** When a document of a collection is live: while its `field` holds `equals`, with `true` always, with `false` never. */
export type LiveRule = boolean | { field: string; equals: string };

export interface FieldProblem {
  field: string;
  path: string;
  message: string;
}

export interface OpenedGaps {
  /** The live language the gaps stand in; `undefined` where the document has none. */
  locale: string | undefined;
  problems: FieldProblem[];
}

export function assertLiveRules(model: ContentModel, rules: Readonly<Record<string, LiveRule>>): void {
  const refuse = (cause: string): never => {
    throw new Error(`migrations: ${cause}; correct liveWhen in the config of migrations-default`);
  };
  for (const [collection, rule] of Object.entries(rules)) {
    const type = Object.hasOwn(model.types, collection) ? model.types[collection] : undefined;
    if (type === undefined) return refuse(`liveWhen names unknown collection "${collection}"`);
    if (typeof rule === "boolean") continue;
    const { field, equals } = rule;
    const declared = Object.hasOwn(type.fields, field) ? type.fields[field] : undefined;
    if (declared === undefined) return refuse(`liveWhen.${collection} names unknown field "${field}"`);
    const { options } = contentFieldDefinition(declared);
    if (options !== undefined && !options.includes(equals))
      refuse(`liveWhen.${collection}: "${equals}" is no option of "${field}" (${options.join(", ")})`);
  }
}

function gapRules(
  model: ContentModel,
  completeness: Completeness | undefined,
  collection: string,
  only?: string,
): GapRules {
  const fields = model.types[collection]?.fields ?? {};
  const judged =
    only === undefined ? fields : Object.fromEntries(Object.entries(fields).filter(([field]) => field === only));
  return { type: collection, fields: judged, ...(completeness === undefined ? {} : { completeness }) };
}

function problemsAt(paths: readonly string[]): FieldProblem[] {
  return paths.map((path) => ({ field: path.split("/")[1] ?? "", path, message: "required" }));
}

function storedGaps(rules: GapRules, stored: ContentDocument): Gaps {
  try {
    return documentGaps(rules, stored);
  } catch (thrown) {
    if (!(thrown instanceof MarkupRefused)) throw thrown;
    return { paths: [], total: 0 };
  }
}

function moreGaps(
  model: ContentModel,
  completeness: Completeness | undefined,
  collection: string,
  current: ContentDocument,
  patch: Record<string, unknown>,
): FieldProblem[] {
  const next = { ...current, ...patch };
  return Object.keys(patch).flatMap((field) => {
    const rules = gapRules(model, completeness, collection, field);
    const before = storedGaps(rules, current);
    const after = documentGaps(rules, next);
    if (after.total <= before.total) return [];
    const added = after.paths.filter((path) => !before.paths.includes(path));
    return problemsAt(added.length > 0 ? added : after.paths);
  });
}

export interface Write {
  migration: Migration;
  rule: Exclude<LiveRule, false>;
  documentId: string;
  locale: string | undefined;
  current: ContentDocument;
  patch: Record<string, unknown>;
  /** What earlier writes of this run would have left in every language; empty where they were written. */
  carried: Readonly<Record<string, unknown>>;
}

interface View {
  locale: string | undefined;
  document: Readonly<Record<string, unknown>>;
}

function given(values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

function after(migration: Migration, context: MigrationContext): Readonly<Record<string, unknown>> {
  try {
    return { ...context.document, ...given(migration.up(context) ?? {}) };
  } catch {
    return context.document;
  }
}

/**
 * The gaps a migration would put into live content with one write, or `null`. What is live is what the document holds
 * once the migration has been through it. A language the write takes live is judged in all its required places, with a
 * state the languages share every language in use; one that was live already only in the places that are newly empty, a
 * field the languages share counting for each live one. Throws `MarkupRefused` where the rule of a field cannot read a
 * text in HTML that would be live then.
 */
export async function openedGaps(
  content: Content,
  completeness: Completeness | undefined,
  write: Write,
): Promise<Result<OpenedGaps | null, ContentError>> {
  const { migration, rule, documentId, locale, current, carried } = write;
  const patch = given(write.patch);
  const model = content.model();
  const fields = model.types[migration.collection]?.fields ?? {};
  const localized = (field: string): boolean => contentFieldDefinition(fields[field] ?? "text").localized === true;
  const isLive = (document: Readonly<Record<string, unknown>>): boolean =>
    rule === true || document[rule.field] === rule.equals;
  const perLocale = rule !== true && localized(rule.field);
  const next = { ...current, ...patch };
  const sharedPatch = Object.fromEntries(Object.entries(patch).filter(([field]) => !localized(field)));
  const inUse = (language: string | undefined, document: ContentDocument): boolean =>
    language === undefined || language === model.defaultLocale || document._translations?.[language] === true;

  const others = async (): Promise<Result<View[], ContentError>> => {
    const views: View[] = [];
    for (const other of model.locales ?? []) {
      if (other === locale) continue;
      const stored = await content.get(migration.collection, documentId, { locale: other });
      if (isErr(stored)) return stored;
      if (stored.value === null || (!perLocale && !inUse(other, stored.value))) continue;
      views.push({
        locale: other,
        document: after(migration, { document: { ...stored.value, ...carried, ...sharedPatch }, locale: other }),
      });
    }
    return ok(views);
  };

  if (isLive(next) && !isLive(current)) {
    const rest = perLocale ? ok([]) : await others();
    if (isErr(rest)) return rest;
    const own = perLocale || inUse(locale, current) ? [{ locale, document: next }] : [];
    for (const view of [...own, ...rest.value]) {
      const gaps = documentGaps(gapRules(model, completeness, migration.collection), view.document);
      if (gaps.total > 0) return ok({ locale: view.locale, problems: problemsAt(gaps.paths) });
    }
    return ok(null);
  }

  const problems = moreGaps(model, completeness, migration.collection, current, patch);
  if (problems.length === 0) return ok(null);
  if (isLive(next)) return ok({ locale, problems });
  const shared = problems.filter((problem) => !localized(problem.field));
  if (!perLocale || shared.length === 0) return ok(null);
  const rest = await others();
  if (isErr(rest)) return rest;
  const live = rest.value.find((view) => isLive(view.document));
  return ok(live === undefined ? null : { locale: live.locale, problems: shared });
}
