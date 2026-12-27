import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { SLUG_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const SHOWN = 10;

interface LongSlug {
  id: string;
  column: string;
  length: number;
}

function longSlugs(file: string, table: string, columns: readonly string[]): LongSlug[] {
  const existing = existingColumns(file, table);
  if (existing === undefined || !existing.has("id")) return [];
  const present = columns.filter((column) => IDENTIFIER.test(column) && existing.has(column));
  if (present.length === 0) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return present.flatMap((column) => {
      const rows = db
        .prepare(
          `SELECT id, length("${column}") AS length FROM "${table}" WHERE typeof("${column}") = 'text' AND length("${column}") > ?`,
        )
        .all(SLUG_MAX_LENGTH);
      return boundaryCast<Array<{ id: unknown; length: number }>>(rows, "host").map((row) => ({
        id: String(row.id),
        column,
        length: row.length,
      }));
    });
  } finally {
    db.close();
  }
}

/**
 * `data/slug-length`: stored values of `slug` fields longer than `SLUG_MAX_LENGTH`, which 7.0 refuses on every write.
 * One finding per collection, naming the longest values with entry, field, length and bound.
 */
export function slugLengthFindings(file: string, model: DataContentModel | undefined): Finding[] {
  if (model === undefined) return [];
  const locales = model.locales ?? [];
  const findings: Finding[] = [];
  for (const [typeName, type] of Object.entries(model.types)) {
    const columns = Object.entries(type.fields)
      .filter(([, field]) => field.slug === true)
      .flatMap(([name, field]) =>
        field.localized === true ? locales.map((locale) => localizedColumn(name, locale)) : [name],
      );
    const long = longSlugs(file, typeName, columns).sort((a, b) => b.length - a.length || a.id.localeCompare(b.id));
    if (long.length === 0) continue;
    const shown = long.slice(0, SHOWN).map((slug) => `${slug.id} (${slug.column}, ${slug.length} characters)`);
    findings.push({
      id: `data/slug-length:${typeName}`,
      rule: "data/slug-length",
      severity: "warning",
      tier: "data",
      where: { path: typeName },
      message: `${long.length} stored slug(s) of "${typeName}" are longer than ${SLUG_MAX_LENGTH} characters: ${shown.join(", ")}${long.length > SHOWN ? `, and ${long.length - SHOWN} more` : ""}`,
      suggestion: `shorten the slug before the update`,
      fix: { kind: "none" },
      docs: upgradingDocs("data-slug-length"),
    });
  }
  return findings;
}
