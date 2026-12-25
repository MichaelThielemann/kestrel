import type { Ajv2020, ErrorObject } from "ajv/dist/2020.js";
import { brokenValueRules, VALUE_RULES, valueRuleSentence, type ValueRule } from "@michaelthielemann/kestrel-contracts/helpers/value-rules";
import { sanitize } from "./sanitize.ts";

const RULES_KEYWORD = "x-kestrel-rules";

interface RulesValidate {
  (data: unknown): boolean;
  errors?: Partial<ErrorObject>[];
}

function ruleNames(schema: unknown): ValueRule[] {
  const list: unknown[] = Array.isArray(schema) ? schema : [];
  const names = list.flatMap((name) => VALUE_RULES.find((rule) => rule === name) ?? []);
  if (names.length === 0 || names.length !== list.length || new Set(names).size !== names.length) {
    throw new Error(`${RULES_KEYWORD} must be a non-empty list of unique rule names out of ${VALUE_RULES.join(", ")}, not ${JSON.stringify(schema)}`);
  }
  return names;
}

/** Adds the keyword `x-kestrel-rules` to `ajv`. Compiling a schema with a list of the wrong form throws. */
export function addRulesKeyword(ajv: Ajv2020): void {
  ajv.addKeyword({
    keyword: RULES_KEYWORD,
    type: "string",
    errors: true,
    compile(schema: unknown, parentSchema) {
      const rules = ruleNames(schema);
      const kind = parentSchema.format === "html" ? "html" : "text";
      const validate: RulesValidate = (data) => {
        if (typeof data !== "string") return true;
        const broken = brokenValueRules(kind === "html" ? sanitize(data) : data, rules, kind);
        validate.errors = broken.map((rule) => ({ keyword: RULES_KEYWORD, params: { rule }, message: valueRuleSentence(rule) }));
        return broken.length === 0;
      };
      return validate;
    },
  });
}
