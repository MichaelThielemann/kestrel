import { _, Name, type Ajv2020 } from "ajv/dist/2020.js";

const JUDGES_THE_REST = /"unevaluated(?:Items|Properties)":/;
const PATTERNS = "patternProperties";

/**
 * Prepares `ajv`, an instance no other schema uses, for `schema`. Where nothing in it says `unevaluatedProperties` or
 * `unevaluatedItems`, ajv keeps no record of the properties its keywords have judged. Otherwise `patternProperties` keeps
 * a record of its own, which is added to that of the keywords before it.
 *
 * Works around a fault of ajv 8.20.0 (`lib/vocabularies/applicator/patternProperties.ts`): it writes straight into the
 * record of the keywords before it, which is `undefined` after a branch of `then`, `else`, `anyOf`, `oneOf` or
 * `dependentSchemas` that did not apply and `true` after one that takes every property, and throws a `TypeError` for a
 * valid value.
 */
export function prepareRecord(ajv: Ajv2020, schema: object): void {
  if (!JUDGES_THE_REST.test(JSON.stringify(schema))) {
    ajv.opts.unevaluated = false;
    return;
  }
  const definition = ajv.getKeyword(PATTERNS);
  if (typeof definition !== "object" || !("code" in definition))
    throw new Error(`ajv defines ${PATTERNS} in another way than ajv 8 does`);
  const rules = ajv.RULES.rules.find((group) => group.rules.some(({ keyword }) => keyword === PATTERNS))?.rules ?? [];
  const next = rules[rules.findIndex(({ keyword }) => keyword === PATTERNS) + 1];
  ajv.removeKeyword(PATTERNS);
  ajv.addKeyword({
    ...definition,
    ...(next === undefined ? {} : { before: next.keyword }),
    code(cxt, type) {
      const { gen, it } = cxt;
      const before = it.props;
      if (!(before instanceof Name)) return definition.code(cxt, type);
      delete it.props;
      definition.code(cxt, type);
      const own = it.props;
      if (own !== undefined)
        gen.if(_`${before} !== true`, () => gen.assign(before, _`Object.assign(${before} || {}, ${own})`));
      it.props = before;
    },
  });
}
