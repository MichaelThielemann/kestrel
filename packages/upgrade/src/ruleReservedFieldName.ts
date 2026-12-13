import { objectProperty } from "./ast.ts";
import { configFiles, moduleConfigObjects, namedProperties, positionOf, startOf } from "./configLiterals.ts";
import type { SourceRule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, upgradingDocs } from "./ruleHelpers.ts";

/** The field names `content-default` reserves for the step arguments of `content.list`. */
export const RESERVED_FIELD_NAMES: readonly string[] = ["sortable", "filter"];

/**
 * `model/reserved-field-name`: a content type in the `content-default` config of `kestrel.config.*` with a field named
 * `sortable` or `filter`. 6.x keeps `?sortable=x` a fixed filter on such a type; 7.0 refuses the model at boot. No fix:
 * renaming the field in the config alone leaves its stored column behind, so the values must move with it; the `data`
 * command counts them as `data/reserved-field-stored`.
 */
export const reservedFieldNameRule: SourceRule = {
  id: "model/reserved-field-name",
  needs: "source",
  since: "7.0.0",
  check(ctx) {
    const findings: Finding[] = [];
    for (const config of configFiles(ctx)) {
      for (const module of moduleConfigObjects(config.source, "content-default")) {
        const types = objectProperty(module, "types");
        if (types?.type !== "ObjectExpression") continue;
        for (const { name: typeName, value: type } of namedProperties(types)) {
          const fields = type.type === "ObjectExpression" ? objectProperty(type, "fields") : undefined;
          if (fields?.type !== "ObjectExpression") continue;
          for (const { name: field, property } of namedProperties(fields)) {
            if (!RESERVED_FIELD_NAMES.includes(field)) continue;
            const { line, column } = positionOf(config.source, startOf(property));
            findings.push(
              finding(
                `model/reserved-field-name:${config.relativePath}:${typeName}.${field}`,
                "model/reserved-field-name",
                `content type "${typeName}" declares a field named "${field}", which 7.0 reserves for a step argument of content.list and refuses at boot`,
                `rename the field in the model, and move its stored values to the new column or key by hand; kestrel upgrade data --db <file> counts the stored values of "${typeName}.${field}"`,
                { file: config.file, line, column, path: `types.${typeName}.fields.${field}` },
                undefined,
                upgradingDocs("model-reserved-field-name"),
              ),
            );
          }
        }
      }
    }
    return findings;
  },
};
