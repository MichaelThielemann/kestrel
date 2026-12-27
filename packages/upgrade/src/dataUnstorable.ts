import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { printable } from "@michaelthielemann/kestrel/logger";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { boundedPointer } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const SHOWN = 20;
const REPLACEMENT = "\ufffd";

interface TextColumn {
  column: string;
  named: string;
  json: boolean;
  text: boolean;
  suggestion?: string;
}

interface Listed {
  first: string[];
  total: number;
}

interface Places {
  cut: Finding[];
  inJson: Listed;
  replaced: Listed;
}

function list(places: Listed, found: readonly string[], total = found.length): void {
  places.first.push(...found.slice(0, SHOWN - places.first.length));
  places.total += total;
}

const TEXTS_BESIDE_THE_MODEL: Readonly<Record<string, readonly TextColumn[]>> = {
  media_items: ["alt", "title", "description", "provenance"].map((column) => ({
    column,
    named: `field "${column}"`,
    json: true,
    text: false,
  })),
  revisions_entries: [{ column: "label", named: 'field "label"', json: false, text: true }],
  workflow_history: [
    {
      column: "comment",
      named: 'field "comment"',
      json: false,
      text: true,
      suggestion:
        "nothing has to be done: no save writes a comment of the history again, so the column keeps the whole text, although every read of it ends there; copy the stored text from here when it is still needed",
    },
  ],
  authn_users: [
    {
      column: "username",
      named: 'field "username"',
      json: false,
      text: true,
      suggestion:
        "the account signs in with the name as it is read, before the update and after it; rename it when it should have another one, and tell the person",
    },
  ],
};

function columnsOf(model: DataContentModel, typeName: string): TextColumn[] {
  return Object.entries(model.types[typeName]?.fields ?? {}).flatMap(([field, { type, localized }]) => {
    const kinds = { json: type === undefined || type === "json", text: type === undefined || type === "string" };
    if (!kinds.json && !kinds.text) return [];
    if (localized !== true) return [{ column: field, named: `field "${field}"`, ...kinds }];
    return (model.locales ?? []).map((locale) => ({
      column: localizedColumn(field, locale),
      named: `field "${field}" in "${locale}"`,
      ...kinds,
    }));
  });
}

function parsed(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

function quoted(text: string): string {
  return printable(JSON.stringify(text));
}

function cutFinding(table: string, id: string, { column, named, suggestion }: TextColumn, stored: string): Finding {
  return {
    id: `data/unstorable-characters:${table}.${column}:${printable(id)}`,
    rule: "data/unstorable-characters",
    severity: "warning",
    tier: "data",
    where: { path: `${table}.${column}` },
    message: `"${table}/${printable(id)}", ${named}: the stored text holds U+0000, where every read of the column ends; it reads as ${quoted(stored.slice(0, stored.indexOf("\0")))}, and stored is ${quoted(stored)}`,
    suggestion:
      suggestion ??
      "the next save writes only what is read today; before it, enter the stored text again by hand without \\u0000 (it is written as a JSON string, so \\n stands for a line break)",
    fix: { kind: "manual" },
    docs: upgradingDocs("data-unstorable-characters"),
  };
}

function read(db: DatabaseSync, table: string, column: TextColumn, places: Places): void {
  const at = `"${column.column}"`;
  const rows = db
    .prepare(
      `SELECT id, CAST(${at} AS BLOB) AS bytes FROM "${table}" WHERE typeof(${at}) = 'text' AND (instr(${at}, char(0)) > 0 OR instr(${at}, char(65533)) > 0 OR instr(${at}, '\\u0000') > 0 OR instr(lower(${at}), '\\ud') > 0) ORDER BY id`,
    )
    .all();
  for (const row of boundaryCast<Array<{ id: unknown; bytes: Uint8Array }>>(rows, "host")) {
    const id = String(row.id);
    const stored = new TextDecoder("utf-8", { ignoreBOM: true }).decode(row.bytes);
    const place = `${printable(id)} (${column.named}`;
    const value = column.json ? parsed(stored) : undefined;
    if (value !== undefined) {
      const { corrected } = correctTexts(value, "");
      list(
        places.inJson,
        corrected.slice(0, SHOWN).map(({ path }) => `${place}, ${printable(boundedPointer(path))})`),
        corrected.length,
      );
    } else if (column.text && stored.includes("\0")) places.cut.push(cutFinding(table, id, column, stored));
    else if (column.text && stored.includes(REPLACEMENT)) list(places.replaced, [`${place})`]);
  }
}

function listFinding(
  id: string,
  table: string,
  { first, total }: Listed,
  message: string,
  suggestion: string,
): Finding[] {
  if (total === 0) return [];
  return [
    {
      id: `data/unstorable-characters:${table}:${id}`,
      rule: "data/unstorable-characters",
      severity: "info",
      tier: "data",
      where: { path: table },
      message: `${total} stored text(s) of "${table}" ${message}: ${first.join(", ")}${total > first.length ? `, and ${total - first.length} more` : ""}`,
      suggestion,
      fix: { kind: "none" },
      docs: upgradingDocs("data-unstorable-characters"),
    },
  ];
}

/**
 * `data/unstorable-characters`: stored texts with U+0000 or a surrogate without its partner, in the content model, the
 * texts of the media items, the names of versions, the comments of the workflow and the names of accounts. A text column that holds U+0000 reads as ended there: one warning
 * per text, with the text as it is stored. A text in a JSON column reads in full, so the places are listed once per
 * collection, as are the texts with U+FFFD, which a text column holds in place of such a surrogate.
 */
export function unstorableCharacterFindings(file: string, model: DataContentModel | undefined): Finding[] {
  const tables = {
    ...(model === undefined
      ? {}
      : Object.fromEntries(Object.keys(model.types).map((type) => [type, columnsOf(model, type)]))),
    ...TEXTS_BESIDE_THE_MODEL,
  };
  const findings: Finding[] = [];
  for (const [table, columns] of Object.entries(tables)) {
    const existing = existingColumns(file, table);
    if (existing === undefined || !existing.has("id")) continue;
    const places: Places = { cut: [], inJson: { first: [], total: 0 }, replaced: { first: [], total: 0 } };
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      for (const column of columns.filter((one) => IDENTIFIER.test(one.column) && existing.has(one.column)))
        read(db, table, column, places);
    } finally {
      db.close();
    }
    for (const finding of places.cut) findings.push(finding);
    findings.push(
      ...listFinding(
        "json",
        table,
        places.inJson,
        "in JSON fields hold U+0000 or a surrogate without its partner",
        "nothing is lost and nothing has to be done: the text reads in full, and the next save takes these characters out and names the text in its answer",
      ),
      ...listFinding(
        "replaced",
        table,
        places.replaced,
        "hold U+FFFD, the character a text column keeps in place of a surrogate without its partner",
        "read the text at that place and correct it by hand where a character is missing; the original character is not stored, and a U+FFFD that was entered as such is no mistake",
      ),
    );
  }
  return findings;
}
