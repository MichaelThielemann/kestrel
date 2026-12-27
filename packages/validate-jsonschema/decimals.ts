import type { Ajv2020, ErrorObject } from "ajv/dist/2020.js";
import {
  decimalsSentence,
  isDecimals,
  MAX_DECIMALS,
  withinDecimals,
} from "@michaelthielemann/kestrel-contracts/helpers/field-bounds";
import { assertNodeOfType } from "./pointer.ts";

const DECIMALS_KEYWORD = "x-kestrel-decimals";

interface DecimalsValidate {
  (data: unknown): boolean;
  errors?: Partial<ErrorObject>[];
}

/** Adds the keyword `x-kestrel-decimals` to `ajv`. Compiling a schema throws where the value is no whole number from 0 to {@link MAX_DECIMALS} or the node has no `"type": "number"`. */
export function addDecimalsKeyword(ajv: Ajv2020): void {
  ajv.addKeyword({
    keyword: DECIMALS_KEYWORD,
    errors: true,
    compile(decimals: unknown, parentSchema, it) {
      assertNodeOfType("number", DECIMALS_KEYWORD, parentSchema, it.errSchemaPath);
      if (!isDecimals(decimals))
        throw new Error(
          `${DECIMALS_KEYWORD} at ${it.errSchemaPath} must be a whole number from 0 to ${MAX_DECIMALS}, not ${JSON.stringify(decimals)}`,
        );
      const validate: DecimalsValidate = (data) => {
        if (typeof data !== "number" || withinDecimals(data, decimals)) return true;
        validate.errors = [{ keyword: DECIMALS_KEYWORD, params: { decimals }, message: decimalsSentence(decimals) }];
        return false;
      };
      return validate;
    },
  });
}
