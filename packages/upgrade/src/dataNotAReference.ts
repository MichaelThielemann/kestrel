import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { printable } from "@michaelthielemann/kestrel/logger";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const SHOWN = 10;
const VALUE_LENGTH = 60;

function shownValue(value: string): string {
  const shown = Array.from(value.slice(0, 2 * VALUE_LENGTH + 2));
  return printable(
    JSON.stringify(shown.length > VALUE_LENGTH ? `${shown.slice(0, VALUE_LENGTH).join("")}\u2026` : value),
  );
}

function wrongValues(file: string, table: string, columns: readonly string[]): string[] {
  const existing = existingColumns(file, table);
  if (existing === undefined || !existing.has("id")) return [];
  const present = columns.filter((column) => IDENTIFIER.test(column) && existing.has(column));
  if (present.length === 0) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return present.flatMap((column) => {
      const rows = db
        .prepare(
          `SELECT id, CAST("${column}" AS TEXT) AS value FROM "${table}" WHERE "${column}" IS NOT NULL ORDER BY id`,
        )
        .all();
      return boundaryCast<Array<{ id: unknown; value: string }>>(rows, "host")
        .filter(({ value }) => !isGeneratedId(value))
        .map(({ id, value }) => `${printable(String(id))} (${column}, ${shownValue(value)})`);
    });
  } finally {
    db.close();
  }
}

/**
 * `data/not-a-reference`: stored values of `ref` fields that do not have the form of an id (a lower-case UUID), with which an
 * export fails. One finding per collection, naming the first values with entry, column and value.
 */
export function notAReferenceFindings(file: string, model: DataContentModel | undefined): Finding[] {
  if (model === undefined) return [];
  const locales = model.locales ?? [];
  const findings: Finding[] = [];
  for (const [typeName, type] of Object.entries(model.types)) {
    const columns = Object.entries(type.fields)
      .filter(([, field]) => field.reference === true)
      .flatMap(([name, field]) =>
        field.localized === true ? locales.map((locale) => localizedColumn(name, locale)) : [name],
      );
    const wrong = wrongValues(file, typeName, columns);
    if (wrong.length === 0) continue;
    findings.push({
      id: `data/not-a-reference:${typeName}`,
      rule: "data/not-a-reference",
      severity: "warning",
      tier: "data",
      where: { path: typeName },
      message: `${wrong.length} stored value(s) in ref fields of "${typeName}" are not an id (a lower-case UUID): ${wrong.slice(0, SHOWN).join(", ")}${wrong.length > SHOWN ? `, and ${wrong.length - SHOWN} more` : ""}`,
      suggestion:
        "choose the entry again in the admin or empty the field; until then every export with this entry fails (not-a-reference)",
      fix: { kind: "none" },
      docs: upgradingDocs("data-not-a-reference"),
    });
  }
  return findings;
}
