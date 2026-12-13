import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence";
import { countColumn, existingColumns } from "./dataColumns.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { RESERVED_FIELD_NAMES } from "./ruleReservedFieldName.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

/** The stored values per `<type>.<field>` of every field named like a reserved one, keyed by locale (`"unlocalized"` for a field with none); `null` where the column could not be read. */
export type ReservedFieldCounts = Record<string, Record<string, number | null>>;

/** Counts the stored values under each field of the model that carries a name 7.0 reserves; a field whose column the table does not have is left out. */
export async function reservedFieldCounts(file: string, db: Persistence, model: DataContentModel): Promise<ReservedFieldCounts> {
  const counts: ReservedFieldCounts = {};
  const locales = model.locales ?? [];
  for (const [typeName, type] of Object.entries(model.types)) {
    for (const [field, definition] of Object.entries(type.fields)) {
      if (!RESERVED_FIELD_NAMES.includes(field)) continue;
      const columns = existingColumns(file, typeName);
      const targets = definition.localized === true ? locales.map((locale) => ({ locale, column: localizedColumn(field, locale) })) : [{ locale: "unlocalized", column: field }];
      const perLocale: Record<string, number | null> = {};
      for (const { locale, column } of targets) perLocale[locale] = columns?.has(column) === true ? await countColumn(db, typeName, column) : null;
      counts[`${typeName}.${field}`] = perLocale;
    }
  }
  return counts;
}

function describe(perLocale: Record<string, number | null>): string {
  return Object.entries(perLocale)
    .map(([locale, n]) => {
      if (n === null) return locale === "unlocalized" ? "not counted" : `not counted in "${locale}"`;
      return locale === "unlocalized" ? `${n} stored value(s)` : `${n} in "${locale}"`;
    })
    .join(", ");
}

/** `data/reserved-field-stored`: a reserved field name with a stored value in some column; a column that holds none is silent. */
export function reservedFieldFindings(counts: ReservedFieldCounts): Finding[] {
  const findings: Finding[] = [];
  for (const [key, perLocale] of Object.entries(counts)) {
    if (Object.values(perLocale).every((n) => n === 0 || n === null)) continue;
    findings.push({
      id: `data/reserved-field-stored:${key}`,
      rule: "data/reserved-field-stored",
      severity: "warning",
      tier: "data",
      where: { path: key },
      message: `"${key}": ${describe(perLocale)}; 7.0 refuses a model that declares a field with this name`,
      suggestion: "rename the field in the model and copy the stored values to the new column with a migration (defineMigration) before the update",
      fix: { kind: "none" },
      docs: upgradingDocs("data-reserved-field-stored"),
    });
  }
  return findings;
}
