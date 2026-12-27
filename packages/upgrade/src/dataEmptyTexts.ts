import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { decisiveFields, keptEmptyTexts } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { FieldDefinition, TypeDefinition } from "@michaelthielemann/kestrel-contracts/content";
import {
  emptyTextConditions,
  type ConditionFields,
} from "@michaelthielemann/kestrel-contracts/helpers/empty-text-conditions";
import { withoutEmptyTexts } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import { schemaOf } from "./dataUncleanHtml.ts";
import { errorText, isRecord } from "./guards.ts";
import type { DataContentModel } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import type { ModuleConfigs } from "./storages.ts";

const RULE = "data/empty-texts";

type Replacers = ReadonlyMap<string, (value: unknown) => unknown>;

interface Counts {
  converted: string[];
  altTexts: string[];
  otherLanguages: string[];
  defaultLanguage: string[];
  conditions: string[];
  fixes: Set<string>;
}

interface Table {
  db: DatabaseSync;
  name: string;
  columns: ReadonlySet<string>;
}

function count({ db, name }: Table, condition: string): number {
  return boundaryCast<{ n: number }>(db.prepare(`SELECT count(*) AS n FROM "${name}" WHERE ${condition}`).get(), "host")
    .n;
}

function emptiedAltTexts(before: unknown, after: unknown): number {
  if (typeof before !== "object" || before === null || typeof after !== "object" || after === null) return 0;
  return Object.entries(before).reduce((sum, [name, member]) => {
    const now: unknown = Reflect.get(after, name);
    return sum + (name === "alt" && member === "" && now === null ? 1 : emptiedAltTexts(member, now));
  }, 0);
}

function readJson(
  table: Table,
  column: string,
  replace: (value: unknown) => unknown,
): { entries: number; altTexts: number } {
  const found = { entries: 0, altTexts: 0 };
  for (const row of table.db
    .prepare(`SELECT "${column}" AS value FROM "${table.name}" WHERE "${column}" LIKE '%""%'`)
    .iterate()) {
    let value: unknown;
    try {
      value = JSON.parse(String(row.value));
    } catch {
      continue;
    }
    const replaced = replace(value);
    if (replaced === value) continue;
    found.entries += 1;
    found.altTexts += emptiedAltTexts(value, replaced);
  }
  return found;
}

type DeclaredType = TypeDefinition & { fields: Record<string, FieldDefinition> };

function contentTypesOf({ types }: DataContentModel): Record<string, DeclaredType> {
  const fieldsOf = (declared: DataContentModel["types"][string]["fields"]) =>
    Object.fromEntries(
      Object.entries(declared).map(([name, { text, localized, required }]): [string, FieldDefinition] => [
        name,
        { type: text === true ? "text" : "json", localized: localized === true, required: required === true },
      ]),
    );
  return Object.fromEntries(
    Object.entries(types).map(([name, { fields }]): [string, DeclaredType] => [
      name,
      { kind: "multi", fields: fieldsOf(fields) },
    ]),
  );
}

function countsOf(
  table: Table,
  model: DataContentModel,
  fields: Record<string, FieldDefinition>,
  conditions: ReturnType<ConditionFields["get"]>,
  replacers: Replacers,
): Counts {
  const counts: Counts = {
    converted: [],
    altTexts: [],
    otherLanguages: [],
    defaultLanguage: [],
    conditions: [],
    fixes: new Set(),
  };
  const locales = model.locales ?? [];
  const defaultLocale = model.defaultLocale ?? locales[0];
  const deciding = new Set(decisiveFields(fields));
  const has = (column: string): boolean => IDENTIFIER.test(column) && table.columns.has(column);

  for (const [field, { type, localized }] of Object.entries(fields)) {
    for (const locale of localized === true ? locales : [undefined]) {
      const column = locale === undefined ? field : localizedColumn(field, locale);
      if (!has(column)) continue;
      const named = locale === undefined ? `"${field}"` : `"${field}" in "${locale}"`;
      const replace = type === "json" ? replacers.get(`${table.name}.${field}`) : undefined;
      if (replace !== undefined) {
        const { entries, altTexts } = readJson(table, column, replace);
        if (entries > 0) counts.converted.push(`${named} inside ${entries} value(s)`);
        if (altTexts > 0) counts.altTexts.push(`${named} ${altTexts}`);
      }
      if (type !== "text") continue;
      const empty = `"${column}" = ''`;
      if (!keptEmptyTexts(fields, locale, defaultLocale).includes(field)) {
        const reading = conditions?.get(field) ?? [];
        const found = count(table, empty);
        if (found === 0) continue;
        if (reading.length === 0 && deciding.has(field) && locale !== undefined)
          counts.defaultLanguage.push(`${named} ${found}`);
        else if (reading.length === 0) counts.converted.push(`${named} ${found}`);
        else counts.conditions.push(`${named} ${found} (${reading.map(({ place }) => place).join("; ")})`);
        for (const { fix } of reading) counts.fixes.add(fix);
      } else {
        const source = localizedColumn(field, defaultLocale ?? "");
        const columns = [...deciding].map((name) => localizedColumn(name, locale ?? ""));
        if (!has(source)) continue;
        const filled = `"${source}" IS NOT NULL AND "${source}" <> ''`;
        const nothing = count(table, `${empty} AND ${filled}`);
        const inherited = columns.every(has)
          ? count(
              table,
              [`"${column}" IS NULL`, filled, ...columns.map((name) => `"${name}" IS NOT NULL`)].join(" AND "),
            )
          : 0;
        if (nothing + inherited > 0)
          counts.otherLanguages.push(`${named} ${nothing} empty and ${inherited} without a value`);
      }
    }
  }
  return counts;
}

function finding(table: string, kind: string, message: string, suggestion: string): Finding {
  return {
    id: `${RULE}:${table}:${kind}`,
    rule: RULE,
    severity: "info",
    tier: "data",
    where: { path: table },
    message,
    suggestion,
    fix: { kind: "none" },
    docs: upgradingDocs("data-empty-texts"),
  };
}

function findingsOf(
  table: string,
  { converted, altTexts, otherLanguages, defaultLanguage, conditions, fixes }: Counts,
): Finding[] {
  return [
    ...(converted.length === 0
      ? []
      : [
          finding(
            table,
            "converted",
            `empty texts of "${table}" that 7.0 stores as null after its first start: ${converted.join(", ")}`,
            "nothing has to be done for the data; code of your own that reads such a text takes null, for example with text ?? ''; not counted, since they stay: all empty texts of a JSON value whose schema refuses null in one of these places by a rule beside the type, such as not or then, and those a condition inside the schema tells from null, such as if",
          ),
        ]),
    ...(altTexts.length === 0
      ? []
      : [
          finding(
            table,
            "alt",
            `empty alternative texts (alt) inside JSON fields of "${table}" that become null: ${altTexts.join(", ")}`,
            "an empty alternative text marks a decorative image and null says that none was entered; where your component takes null for a missing text and shows another one, such as the text of the file, mark the decorative images in another way",
          ),
        ]),
    ...(otherLanguages.length === 0
      ? []
      : [
          finding(
            table,
            "other-languages",
            `texts of "${table}" that another language has not, while the default language has them: ${otherLanguages.join(", ")}`,
            "nothing has to be done for the data: a localized text that was emptied in another language than the default one stays an empty text; a page shows neither of the two, and only a read that asks for the default language, such as a data file with fallback: true, fills the one without a value",
          ),
        ]),
    ...(defaultLanguage.length === 0
      ? []
      : [
          finding(
            table,
            "default-language",
            `empty texts of "${table}" that 7.0 stores as null after its first start, and without which 6.x answers that the entry does not exist in the default language: ${defaultLanguage.join(", ")}`,
            "nothing has to be done for the data: 7.0 records beside the null that the language was stored, so each entry keeps its language and its address; 6.x does not read that record and answers such an entry with a redirect or as not found, so go back to 6.x only with the backup taken before the first start; enter the text where one is missing, and have code of your own that reads it take null",
          ),
        ]),
    ...(conditions.length === 0
      ? []
      : [
          finding(
            table,
            "conditions",
            `empty texts of "${table}" that stay, because a condition answers an empty text differently from null, or may: ${conditions.join(", ")}`,
            `nothing changes: they stay empty texts, so the condition holds for the same entries as before; to have them stored as null as well, ${[...fixes].join("; ")}, and the next start stores them so`,
          ),
        ]),
  ];
}

/**
 * `data/empty-texts`: the stored empty texts and what 7.0 makes of them, counted per collection, field and language: the
 * ones its first start stores as `null`, apart from them the alternative texts and the texts without which 6.x does not
 * find an entry in the default language, and the ones that stay, in another language than the default one and in the
 * fields a declared condition reads. The config of `validate-jsonschema` knows the texts inside JSON fields.
 */
export function emptyTextFindings(
  file: string,
  model: DataContentModel | undefined,
  { configs, steps = [] }: Pick<ModuleConfigs, "configs" | "steps">,
  root: string,
): Finding[] {
  if (model === undefined) return [];
  const findings: Finding[] = [];
  const schemas = configs.get("validate-jsonschema");
  const replacers = new Map<string, (value: unknown) => unknown>();
  for (const [target, source] of Object.entries(
    isRecord(schemas) && isRecord(schemas.schemas) ? schemas.schemas : {},
  )) {
    try {
      const schema = schemaOf(root, source);
      replacers.set(target, (value) => withoutEmptyTexts(schema, value));
    } catch (err) {
      findings.push(
        finding(
          target,
          "unreadable",
          `the empty texts inside "${target}" were not counted, because its schema could not be read: ${errorText(err)}`,
          "correct the schema and run the command again; the first start of 7.0 needs it as well",
        ),
      );
    }
  }
  const types = contentTypesOf(model);
  const conditions = emptyTextConditions(
    { types },
    {
      configs: [
        ...[...configs].map(([module, config]) => ({ module, config })),
        { module: "site-default", config: { routes: model.routes } },
      ],
      steps,
    },
  );
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const name of Object.keys(model.types)) {
      const columns = existingColumns(file, name);
      if (columns !== undefined)
        findings.push(
          ...findingsOf(
            name,
            countsOf({ db, name, columns }, model, types[name]?.fields ?? {}, conditions.get(name), replacers),
          ),
        );
    }
  } finally {
    db.close();
  }
  return findings;
}
