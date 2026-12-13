import type { Rule } from "./plugin.ts";
import { cronSyntaxRule } from "./ruleCron.ts";
import { localeCodeRule } from "./ruleLocaleCode.ts";
import { reservedFieldNameRule } from "./ruleReservedFieldName.ts";

/**
 * The rules for the jump from `SOURCE_MAJOR` to the next major. Each checks for one change of that major and
 * carries `since` with the version that made it, so `--from` drops it for a project that already has the change.
 * A jump rule stays in this list for one major; the CLI of that major keeps it afterwards.
 */
export const JUMP_RULES: readonly Rule[] = [cronSyntaxRule, localeCodeRule, reservedFieldNameRule];
