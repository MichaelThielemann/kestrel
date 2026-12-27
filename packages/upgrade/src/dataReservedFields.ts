import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { countColumn, existingColumns } from "./dataColumns.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { RESERVED_FIELD_NAMES } from "./ruleReservedFieldName.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

/** The stored values per `<type>.<field>` of every field named like a reserved one, keyed by locale (`"unlocalized"` for a field with none); `null` where the column could not be read. */
export type ReservedFieldCounts = Record<string, Record<string, number | null>>;

/**
 * Counts the stored values under each reserved field name of every content type. A field the model declares is counted
 * in the column the model gives it, `null` where the table has none; a name the model does not declare, as after the
 * rename the finding asks for, is counted in every such column the table still holds, plain or per locale.
 */
export async function reservedFieldCounts(
  file: string,
  db: Persistence,
  model: DataContentModel,
): Promise<ReservedFieldCounts> {
  const counts: ReservedFieldCounts = {};
  const locales = model.locales ?? [];
  for (const [typeName, type] of Object.entries(model.types)) {
    const columns = existingColumns(file, typeName);
    for (const field of RESERVED_FIELD_NAMES) {
      const definition = type.fields[field];
      const plain = [{ locale: "unlocalized", column: field }];
      const perLocale = locales.map((locale) => ({ locale, column: localizedColumn(field, locale) }));
      const candidates =
        definition === undefined ? [...plain, ...perLocale] : definition.localized === true ? perLocale : plain;
      const targets =
        definition === undefined ? candidates.filter((target) => columns?.has(target.column) === true) : candidates;
      if (targets.length === 0) continue;
      const found: Record<string, number | null> = {};
      for (const { locale, column } of targets)
        found[locale] = columns?.has(column) === true ? await countColumn(db, typeName, column) : null;
      counts[`${typeName}.${field}`] = found;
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
      suggestion:
        "rename the field in the model and copy the stored values to the new column with a migration (defineMigration) before the update",
      fix: { kind: "none" },
      docs: upgradingDocs("data-reserved-field-stored"),
    });
  }
  return findings;
}
