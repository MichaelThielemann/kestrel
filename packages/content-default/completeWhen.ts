import type { ContentModel, FieldDefinition, TypeDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { EmptyTexts } from "./emptyTexts.ts";

/** What keeps a write from being stored: `missing` in a locale whose field `field` holds `equals`. */
export interface Unmet {
  field: string;
  equals: string;
  missing: string[];
}

/**
 * The required localized fields a write leaves without a value in the state `completeWhen` names: all of them when it
 * takes `locale` into that state, only the ones it empties when the locale is in it already, so that a field that was
 * empty before stands in the way of no other change. `null` when there are none. `before` is the stored row and `after`
 * holds the columns as the write leaves them.
 */
export function unmetCompleteWhen(
  types: ContentModel["types"],
  typeName: string,
  before: Document | null,
  after: Readonly<Record<string, unknown>>,
  locale: string | undefined,
  emptyTexts: EmptyTexts,
): Unmet | null {
  const { completeWhen: rule, fields }: Pick<TypeDefinition, "completeWhen" | "fields"> = types[typeName] ?? {
    fields: {},
  };
  if (rule === undefined || locale === undefined) return null;
  const state = localizedColumn(rule.field, locale);
  if (after[state] !== rule.equals) return null;
  const holds = (row: Readonly<Record<string, unknown>> | null, name: string): boolean =>
    (emptyTexts.stored(typeName, name, row?.[localizedColumn(name, locale)], locale) ?? null) !== null;
  const reaches = before === null || before[state] !== rule.equals;
  const missing = Object.entries(fields)
    .map(([name, raw]): [string, FieldDefinition] => [name, contentFieldDefinition(raw)])
    .filter(
      ([name, { localized, required }]) =>
        localized === true &&
        required === true &&
        name !== rule.field &&
        !holds(after, name) &&
        (reaches || holds(before, name)),
    )
    .map(([name]) => name);
  return missing.length === 0 ? null : { ...rule, missing };
}
