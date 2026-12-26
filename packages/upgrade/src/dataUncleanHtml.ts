import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { printable } from "@michaelthielemann/kestrel/logger";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { isSchemaNode, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { MARKUP_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { uncleanTexts } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import { errorText, isRecord } from "./guards.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const UNCLEAN = { rule: "data/unclean-html", docs: upgradingDocs("data-unclean-html") };
const DEEP = { rule: "data/deep-html", docs: upgradingDocs("data-deep-html") };
const SHOWN = 10;
const SHOWN_PARTS = 5;
const LONGEST_NAME = 60;
const RICHTEXT: SchemaNode = { type: "string", format: "html" };

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function shortened(name: string): string {
  return printable(name.length > LONGEST_NAME ? `${name.slice(0, LONGEST_NAME)}…` : name);
}

interface StoredText {
  isTooDeep: boolean;
  named: string;
}

interface Named {
  count: number;
  texts: string[];
}

function listed({ count, texts }: Named): string {
  return `${texts.join(", ")}${count > texts.length ? `, and ${count - texts.length} more, which --all names` : ""}`;
}

function* uncleanIn(db: DatabaseSync, table: string, column: string, isJson: boolean, schema: SchemaNode): Generator<StoredText> {
  const rows = db.prepare(`SELECT id, "${column}" AS value FROM "${table}" WHERE typeof("${column}") = 'text' ORDER BY id`).iterate();
  for (const row of rows) {
    const { id, value } = boundaryCast<{ id: unknown; value: string }>(row, "host");
    for (const { path, removed, isTooDeep = false } of uncleanTexts(schema, isJson ? parsed(value) : value)) {
      const more = removed.length > SHOWN_PARTS ? [`and ${removed.length - SHOWN_PARTS} more parts`] : [];
      const parts = isTooDeep ? "" : `: ${[...removed.slice(0, SHOWN_PARTS).map(shortened), ...more].join(", ")}`;
      yield { isTooDeep, named: `${shortened(String(id))} (${[column, ...path].map((key) => shortened(String(key))).join("/")}${parts})` };
    }
  }
}

function schemaOf(root: string, source: unknown): SchemaNode {
  const schema: unknown = typeof source === "string" ? JSON.parse(readFileSync(resolve(root, source), "utf8")) : source;
  if (!isSchemaNode(schema)) throw new Error("it is no JSON object");
  return schema;
}

function htmlSources(config: unknown, model: DataContentModel | undefined): Array<{ target: string; source: unknown; step: string }> {
  const { schemas, rawHtml } = isRecord(config) ? config : {};
  const found = new Map((isRecord(schemas) ? Object.entries(schemas) : []).map(([target, source]) => [target, { target, source, step: `validate.sanitize:${target}` }]));
  for (const [type, { fields }] of Object.entries(model?.types ?? {})) {
    for (const [field, declared] of Object.entries(fields)) {
      const target = `${type}.${field}`;
      if (declared.richtext === true) found.set(target, { target, source: RICHTEXT, step: `validate.sanitizeHtml:${field}` });
    }
  }
  return [...found.values()].filter(({ target }) => !isRecord(rawHtml) || !Object.hasOwn(rawHtml, target));
}

/**
 * `data/unclean-html`: stored texts at a place a schema of the `validate-jsonschema` config marks with `format: "html"`,
 * and in a `richtext` field, that lose something when they are cleaned, such as a script. A write cleans them; until then
 * they are read as they are stored. A field the config names in `rawHtml` is left out. One finding per field, naming
 * entry, place and what cleaning takes out: for the first ten texts, or for each one with `isComplete`.
 *
 * `data/deep-html`: those of them whose elements nest deeper than `MARKUP_DEPTH_LIMIT` of
 * `kestrel-contracts/helpers/markup`, which a write refuses, in a finding of their own per field.
 */
export function uncleanHtmlFindings(file: string, root: string, config: unknown, model: DataContentModel | undefined, isComplete = false): Finding[] {
  const findings: Finding[] = [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const { target, source, step } of htmlSources(config, model)) {
      const [typeName = "", field = ""] = target.split(".");
      const declared = model?.types[typeName]?.fields[field];
      const locales = declared?.localized === true ? (model?.locales ?? []) : undefined;
      const existing = existingColumns(file, typeName);
      const columns = (locales === undefined ? [field] : locales.map((locale) => localizedColumn(field, locale))).filter((column) => IDENTIFIER.test(column) && existing?.has(column) === true);
      if (columns.length === 0 || existing?.has("id") !== true) continue;
      const report = ({ rule, docs }: typeof UNCLEAN, id: string, message: string, suggestion: string): void => {
        findings.push({ id: `${rule}:${id}`, rule, severity: "warning", tier: "data", where: { path: target }, message, suggestion, fix: { kind: "none" }, docs });
      };
      try {
        const schema = schemaOf(root, source);
        const unclean: Named = { count: 0, texts: [] };
        const deep: Named = { count: 0, texts: [] };
        for (const column of columns) {
          for (const { isTooDeep, named } of uncleanIn(db, typeName, column, declared?.type === undefined || declared.type === "json", schema)) {
            const group = isTooDeep ? deep : unclean;
            group.count += 1;
            if (isComplete || group.count <= SHOWN) group.texts.push(named);
          }
        }
        if (unclean.count > 0) report(UNCLEAN, target, `${unclean.count} stored text(s) of "${target}" lose markup when they are cleaned, and are read uncleaned until then: ${listed(unclean)}`, `look at each text, then save the entry through a pipeline that runs ${step}, which stores the cleaned text`);
        if (deep.count > 0) report(DEEP, target, `${deep.count} stored text(s) of "${target}" have more than ${MARKUP_DEPTH_LIMIT} elements inside each other: a page still shows them, but a write of the field is refused with the reason markup-too-deep: ${listed(deep)}`, "paste each text again without its formatting, or take out the elements that only wrap others, before the entry is saved");
      } catch (thrown) {
        report(UNCLEAN, `${target}:unread`, `the stored HTML of "${target}" was not checked, because its schema cannot be used: ${errorText(thrown)}`, "correct the schema, then run data again");
      }
    }
  } finally {
    db.close();
  }
  return findings;
}
