import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";

/** The secondary indexes of a content collection by type, as lists of model field names. */
export type TypeIndexes = Record<string, string[][]>;

const SYSTEM_COLUMNS: ReadonlySet<string> = new Set(["createdAt", "updatedAt"]);

/** The problems of the `indexes` config against the content model: an unknown type, an unknown field, `id` or a field named twice in one index. */
export function indexConfigProblems(
  model: ContentModel,
  indexes: TypeIndexes,
): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  for (const [type, lists] of Object.entries(indexes)) {
    const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
    if (definition === undefined) {
      problems.push({ path: ["indexes", type], message: `the content model has no type "${type}"` });
      continue;
    }
    lists.forEach((list, at) => {
      for (const field of list) {
        if (field === "id") problems.push({ path: ["indexes", type, at], message: `"id" is indexed already` });
        else if (!Object.hasOwn(definition.fields, field) && !SYSTEM_COLUMNS.has(field))
          problems.push({ path: ["indexes", type, at], message: `"${type}" has no field "${field}"` });
      }
      if (new Set(list).size !== list.length)
        problems.push({ path: ["indexes", type, at], message: `an index names a field twice (${list.join(", ")})` });
    });
  }
  return problems;
}

/**
 * The index declarations `ensureCollection` takes for `type`: an index that names a localized field becomes one index per
 * locale, each with that locale's column for every localized field in it.
 */
export function collectionIndexes(model: ContentModel, type: string, indexes: TypeIndexes): string[][] {
  const definition = Object.hasOwn(model.types, type) ? model.types[type] : undefined;
  if (definition === undefined) return [];
  const localized = (field: string): boolean =>
    Object.hasOwn(definition.fields, field) && contentFieldDefinition(definition.fields[field]!).localized === true;
  const out: string[][] = [];
  for (const list of indexes[type] ?? []) {
    if (!list.some(localized)) out.push([...list]);
    else
      for (const locale of model.locales ?? [])
        out.push(list.map((field) => (localized(field) ? localizedColumn(field, locale) : field)));
  }
  return out;
}
