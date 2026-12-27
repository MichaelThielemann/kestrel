import { isSchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import {
  ADDRESS_MARK,
  FILLED_MARKS,
  HTML_MARK,
  REFERENCE_MARKS,
  type SchemaMark,
} from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { matchesPattern } from "@michaelthielemann/kestrel-validate-jsonschema/patterns";
import { isRecord } from "./guards.ts";
import type { Rule } from "./plugin.ts";
import { finding, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";
import { schemaAt } from "./ruleSchemaPattern.ts";

const ID = "validate/schema-mark";

const READERS: ReadonlyArray<{ token: string; marks: readonly SchemaMark[] }> = [
  { token: "validate-jsonschema", marks: [HTML_MARK, ADDRESS_MARK, ...FILLED_MARKS] },
  { token: "references-default", marks: REFERENCE_MARKS },
];

/**
 * `validate/schema-mark`: a mark in a schema of the `validate-jsonschema` or `references-default` config, such as
 * `format: "html"` or `x-kestrel-ref`, at a place 7.0 does not read, with which the start fails. No fix: which part of
 * the value is meant is the project's decision.
 */
export const schemaMarkRule: Rule = {
  id: ID,
  since: "7.0.0",
  check(ctx) {
    return READERS.flatMap(({ token, marks }) => {
      const entry = moduleEntry(ctx, token);
      if (entry === undefined || !isRecord(entry.config) || !isRecord(entry.config.schemas)) return [];
      return Object.entries(entry.config.schemas).flatMap(([target, source]) => {
        const { schema, file } = schemaAt(ctx, source);
        if (!isSchemaNode(schema)) return [];
        return schemaWalk(schema, matchesPattern)
          .unread(marks)
          .map(({ place, message, hint }, index) =>
            finding(
              `${ID}:${token}:${target}:${place}:${index}`,
              ID,
              `${target}: ${message}; from 7.0.0 on the start fails with it`,
              hint,
              { file, module: entry.use, path: `${target} ${place}` },
              undefined,
              upgradingDocs("validate-schema-mark"),
            ),
          );
      });
    });
  },
};
