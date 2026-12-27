import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { printable } from "@michaelthielemann/kestrel/logger";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { nestsTooDeep } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { isSchemaNode, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { MARKUP_FIXES, type MarkupReason } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { schemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { uncleanTexts, type UncleanText } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import { matchesPattern } from "@michaelthielemann/kestrel-validate-jsonschema/patterns";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import { errorText, isRecord } from "./guards.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const UNCLEAN = { rule: "data/unclean-html", docs: upgradingDocs("data-unclean-html") };
const DEEP = { rule: "data/deep-html", docs: upgradingDocs("data-deep-html") };
const LEFT_OUT = "a site that reads its texts to the same limits shows the page without them";
const SHOWN = 10;
const SHOWN_PARTS = 5;
const LONGEST_NAME = 60;
const TRASH = "content_trash";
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
  refused?: MarkupReason;
  named: string;
}

interface Named {
  count: number;
  texts: string[];
  reasons: Set<MarkupReason>;
}

const noneNamed = (): Named => ({ count: 0, texts: [], reasons: new Set() });

function fixesOf({ reasons }: Named): string {
  return [...reasons]
    .sort()
    .map((reason) => `for ${reason} ${MARKUP_FIXES[reason]}`)
    .join("; ");
}

function listed({ count, texts }: Named): string {
  return `${texts.join(", ")}${count > texts.length ? `, and ${count - texts.length} more, which --all names` : ""}`;
}

function placeOf(id: unknown, column: string, path: ReadonlyArray<string | number>): string {
  return `${shortened(String(id))} (${[column, ...path].map((key) => shortened(String(key))).join("/")}`;
}

function declaredUnclean(schema: SchemaNode, value: unknown): UncleanText[] {
  const texts = uncleanTexts(schema, value);
  if (texts.length === 0 || typeof value !== "object" || nestsTooDeep(value)) return texts;
  const undeclared = schemaWalk(schema, matchesPattern).undeclared(value);
  return texts.filter(({ path }) => !undeclared.some((place) => place.path.every((key, index) => key === path[index])));
}

function* uncleanIn(
  db: DatabaseSync,
  table: string,
  column: string,
  isJson: boolean,
  schema: SchemaNode,
): Generator<StoredText> {
  const rows = db
    .prepare(`SELECT id, "${column}" AS value FROM "${table}" WHERE typeof("${column}") = 'text' ORDER BY id`)
    .iterate();
  for (const row of rows) {
    const { id, value } = boundaryCast<{ id: unknown; value: string }>(row, "host");
    for (const { path, removed, refused } of declaredUnclean(schema, isJson ? parsed(value) : value)) {
      const more = removed.length > SHOWN_PARTS ? [`and ${removed.length - SHOWN_PARTS} more parts`] : [];
      const parts = refused ?? [...removed.slice(0, SHOWN_PARTS).map(shortened), ...more].join(", ");
      yield { ...(refused === undefined ? {} : { refused }), named: `${placeOf(id, column, path)}: ${parts})` };
    }
  }
}

function* deepInTrash(
  db: DatabaseSync,
  type: string,
  field: string,
  isLocalized: boolean,
  schema: SchemaNode,
): Generator<StoredText> {
  const rows = db
    .prepare(`SELECT documentId, locale, fields FROM "${TRASH}" WHERE type = ? ORDER BY documentId, locale, id`)
    .iterate(type);
  for (const row of rows) {
    const { documentId, locale, fields } = boundaryCast<{ documentId: unknown; locale: unknown; fields: string }>(
      row,
      "host",
    );
    const kept = parsed(fields);
    if (!isRecord(kept)) continue;
    const column = isLocalized ? localizedColumn(field, String(locale)) : field;
    for (const { path, refused } of declaredUnclean(schema, kept[field]))
      if (refused !== undefined) yield { refused, named: `${placeOf(documentId, column, path)}: ${refused})` };
  }
}

/** The JSON Schema a target of the `validate-jsonschema` config names: `source` itself, or the file at that path below `root`. */
export function schemaOf(root: string, source: unknown): SchemaNode {
  const schema: unknown = typeof source === "string" ? JSON.parse(readFileSync(resolve(root, source), "utf8")) : source;
  if (!isSchemaNode(schema)) throw new Error("it is no JSON object");
  return schema;
}

interface HtmlSource {
  target: string;
  source: unknown;
  step: string;
  isRaw: boolean;
}

function htmlSources(config: unknown, model: DataContentModel | undefined): HtmlSource[] {
  const { schemas, rawHtml } = isRecord(config) ? config : {};
  const found = new Map(
    (isRecord(schemas) ? Object.entries(schemas) : []).map(([target, source]) => [
      target,
      { target, source, step: `validate.sanitize:${target}` },
    ]),
  );
  for (const [type, { fields }] of Object.entries(model?.types ?? {})) {
    for (const [field, declared] of Object.entries(fields)) {
      const target = `${type}.${field}`;
      if (declared.richtext === true)
        found.set(target, { target, source: RICHTEXT, step: `validate.sanitizeHtml:${field}` });
    }
  }
  return [...found.values()].map((source) => ({
    ...source,
    isRaw: isRecord(rawHtml) && Object.hasOwn(rawHtml, source.target),
  }));
}

/**
 * `data/unclean-html`: stored texts at a place a schema of the `validate-jsonschema` config marks with `format: "html"`,
 * and in a `richtext` field, that lose something when they are cleaned, such as a script. A write cleans them; until then
 * they are read as they are stored. A field the config names in `rawHtml` is left out, and so is a text in a part the
 * schema no longer declares, which `data/undeclared-content` counts. One finding per field, naming entry, place and what
 * cleaning takes out: for the first ten texts, or for each one with `isComplete`.
 *
 * `data/deep-html`: those of them that are over a limit of `kestrel-contracts/helpers/markup`, which a write refuses, each
 * with its reason, in a finding of their own per field, and another one for the texts of entries in the trash, which
 * cannot be brought back with them. A field in `rawHtml` is looked at as well: a write stores such a text there, but a site
 * may leave it out.
 */
export function uncleanHtmlFindings(
  file: string,
  root: string,
  config: unknown,
  model: DataContentModel | undefined,
  isComplete = false,
): Finding[] {
  const findings: Finding[] = [];
  const db = new DatabaseSync(file, { readOnly: true });
  const add = (group: Named, { refused, named }: StoredText): void => {
    group.count += 1;
    if (refused !== undefined) group.reasons.add(refused);
    if (isComplete || group.count <= SHOWN) group.texts.push(named);
  };
  const keepsTrash = existingColumns(file, TRASH)?.has("fields") === true;
  try {
    for (const { target, source, step, isRaw } of htmlSources(config, model)) {
      const [typeName = "", field = ""] = target.split(".");
      const declared = model?.types[typeName]?.fields[field];
      const locales = declared?.localized === true ? (model?.locales ?? []) : undefined;
      const existing = existingColumns(file, typeName);
      const columns = (
        locales === undefined ? [field] : locales.map((locale) => localizedColumn(field, locale))
      ).filter((column) => IDENTIFIER.test(column) && existing?.has(column) === true);
      if (columns.length === 0 || existing?.has("id") !== true) continue;
      const report = ({ rule, docs }: typeof UNCLEAN, id: string, message: string, suggestion: string): void => {
        findings.push({
          id: `${rule}:${id}`,
          rule,
          severity: "warning",
          tier: "data",
          where: { path: target },
          message,
          suggestion,
          fix: { kind: "none" },
          docs,
        });
      };
      try {
        const schema = schemaOf(root, source);
        const [unclean, deep, trashed] = [noneNamed(), noneNamed(), noneNamed()];
        for (const column of columns) {
          for (const text of uncleanIn(
            db,
            typeName,
            column,
            declared?.type === undefined || declared.type === "json",
            schema,
          ))
            add(text.refused === undefined ? unclean : deep, text);
        }
        if (keepsTrash && !isRaw)
          for (const text of deepInTrash(db, typeName, field, locales !== undefined, schema)) add(trashed, text);
        if (unclean.count > 0 && !isRaw)
          report(
            UNCLEAN,
            target,
            `${unclean.count} stored text(s) of "${target}" lose markup when they are cleaned, and are read uncleaned until then: ${listed(unclean)}`,
            `look at each text, then save the entry through a pipeline that runs ${step}, which stores the cleaned text`,
          );
        if (deep.count > 0) {
          const written = isRaw
            ? "a write still stores them, since the config names the field in rawHtml"
            : "a write of the field is refused with the reason named here";
          report(
            DEEP,
            target,
            `${deep.count} stored text(s) of "${target}" are over a limit on HTML: ${LEFT_OUT}, and ${written}: ${listed(deep)}`,
            `change each text ${isRaw ? "where it comes from" : "before its entry is saved"}: ${fixesOf(deep)}`,
          );
        }
        if (trashed.count > 0)
          report(
            DEEP,
            `${target}:trash`,
            `${trashed.count} text(s) of "${target}" in the trash are over a limit on HTML, so their entries cannot be brought back: ${listed(trashed)}`,
            "nothing to do, unless one of these entries is needed again: each goes for good when its time in the trash ends",
          );
      } catch (thrown) {
        report(
          isRaw ? DEEP : UNCLEAN,
          `${target}:unread`,
          `the stored HTML of "${target}" was not checked, because its schema cannot be used: ${errorText(thrown)}`,
          "correct the schema, then run data again",
        );
      }
    }
  } finally {
    db.close();
  }
  return findings;
}
