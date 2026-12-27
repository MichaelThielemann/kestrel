import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { printable } from "@michaelthielemann/kestrel/logger";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { JSON_DEPTH_LIMIT, nestsTooDeep } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import { isRecord } from "./guards.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const RULE = "data/deep-json";
const SHOWN = 10;
const TRASH = "content_trash";
const SHORTEST_TOO_DEEP = 2 * (JSON_DEPTH_LIMIT + 1);

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function* deepIn(db: DatabaseSync, table: string, column: string): Generator<string> {
  const rows = db
    .prepare(
      `SELECT id, "${column}" AS value FROM "${table}" WHERE typeof("${column}") = 'text' AND length("${column}") >= ? ORDER BY id`,
    )
    .iterate(SHORTEST_TOO_DEEP);
  for (const row of rows) {
    const { id, value } = boundaryCast<{ id: unknown; value: string }>(row, "host");
    if (nestsTooDeep(parsed(value))) yield `${printable(String(id))} (${column})`;
  }
}

function* deepInTrash(db: DatabaseSync, type: string, fields: readonly string[]): Generator<string> {
  const rows = db
    .prepare(
      `SELECT documentId, locale, fields FROM "${TRASH}" WHERE type = ? AND length(fields) >= ? ORDER BY documentId, locale, id`,
    )
    .iterate(type, SHORTEST_TOO_DEEP);
  for (const row of rows) {
    const {
      documentId,
      locale,
      fields: text,
    } = boundaryCast<{ documentId: unknown; locale: unknown; fields: string }>(row, "host");
    const kept = parsed(text);
    if (!isRecord(kept)) continue;
    for (const field of fields)
      if (nestsTooDeep(kept[field]))
        yield `${printable(String(documentId))} (${typeof locale === "string" ? `${field} in ${printable(locale)}` : field})`;
  }
}

function finding(
  id: string,
  type: string,
  places: readonly string[],
  isComplete: boolean,
  message: string,
  suggestion: string,
): Finding[] {
  if (places.length === 0) return [];
  const shown = isComplete ? places : places.slice(0, SHOWN);
  const rest = places.length > shown.length ? `, and ${places.length - shown.length} more, which --all names` : "";
  return [
    {
      id: `${RULE}:${id}`,
      rule: RULE,
      severity: "warning",
      tier: "data",
      where: { path: type },
      message: `${places.length} stored value(s) of "${type}" ${message}: ${shown.join(", ")}${rest}`,
      suggestion,
      fix: { kind: "none" },
      docs: upgradingDocs("data-deep-json"),
    },
  ];
}

/**
 * `data/deep-json`: stored values of `json` fields with more lists and objects inside each other than
 * `JSON_DEPTH_LIMIT` of `kestrel-contracts/helpers/json-depth`, which a write refuses and a read may not get through.
 * One finding per collection, and another one for its entries in the trash, which cannot be brought back with them; each
 * names the first ten values, or every one with `isComplete`.
 */
export function deepJsonFindings(file: string, model: DataContentModel | undefined, isComplete = false): Finding[] {
  if (model === undefined) return [];
  const findings: Finding[] = [];
  const keepsTrash = existingColumns(file, TRASH)?.has("fields") === true;
  const over = `have more than ${JSON_DEPTH_LIMIT} lists and objects inside each other`;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const [type, { fields }] of Object.entries(model.types)) {
      const json = Object.entries(fields).filter(
        ([, declared]) => declared.type === undefined || declared.type === "json",
      );
      const existing = existingColumns(file, type);
      const columns = json
        .flatMap(([field, { localized }]) =>
          localized === true ? (model.locales ?? []).map((locale) => localizedColumn(field, locale)) : [field],
        )
        .filter((column) => IDENTIFIER.test(column) && existing?.has("id") === true && existing.has(column));
      findings.push(
        ...finding(
          type,
          type,
          columns.flatMap((column) => [...deepIn(db, type, column)]),
          isComplete,
          `${over}: a write of the field is refused with the reason value-too-deep, and a page may not be able to read it`,
          "save the field with a value that has fewer lists and objects which only wrap others",
        ),
        ...finding(
          `${type}:trash`,
          type,
          keepsTrash
            ? [
                ...deepInTrash(
                  db,
                  type,
                  json.map(([field]) => field),
                ),
              ]
            : [],
          isComplete,
          `in the trash ${over}, so their entries cannot be brought back; the reason is value-too-deep`,
          "nothing to do, unless one of these entries is needed again: each goes for good when its time in the trash ends",
        ),
      );
    }
  } finally {
    db.close();
  }
  return findings;
}
