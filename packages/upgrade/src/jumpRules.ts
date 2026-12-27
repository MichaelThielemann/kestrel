import type { Rule } from "./plugin.ts";
import { accountRightsRule } from "./ruleAccountRights.ts";
import { auditRetentionRule } from "./ruleAuditRetention.ts";
import { cronSyntaxRule } from "./ruleCron.ts";
import { hashFormatRule, passwordHashRule } from "./ruleAuthnHash.ts";
import { identityReadOrderRule } from "./ruleIdentityReadOrder.ts";
import { localeCodeRule } from "./ruleLocaleCode.ts";
import { mfaCheckRule } from "./ruleMfaCheck.ts";
import { pageFallbackRule } from "./rulePageFallback.ts";
import { persistenceV2Rule } from "./rulePersistenceV2.ts";
import { insightsV2Rule } from "./ruleInsightsV2.ts";
import { rendererV2Rule } from "./ruleRendererV2.ts";
import { publicWriteRule } from "./rulePublicWrite.ts";
import { rawHtmlRule } from "./ruleRawHtml.ts";
import { reservedFieldNameRule } from "./ruleReservedFieldName.ts";
import { replicaSiteIdRule } from "./ruleReplicaSiteId.ts";
import { restoreChecksumRule } from "./ruleRestoreChecksum.ts";
import { schemaMarkRule } from "./ruleSchemaMark.ts";
import { schemaPatternRule } from "./ruleSchemaPattern.ts";
import { stepEffectRule } from "./ruleStepEffect.ts";

/**
 * The rules for the jump from `SOURCE_MAJOR` to the next major. Each checks for one change of that major and
 * carries `since` with the version that made it, so `--from` drops it for a project that already has the change.
 * A jump rule stays in this list for one major; the CLI of that major keeps it afterwards.
 */
export const JUMP_RULES: readonly Rule[] = [
  cronSyntaxRule,
  localeCodeRule,
  reservedFieldNameRule,
  publicWriteRule,
  stepEffectRule,
  passwordHashRule,
  hashFormatRule,
  accountRightsRule,
  mfaCheckRule,
  identityReadOrderRule,
  auditRetentionRule,
  restoreChecksumRule,
  replicaSiteIdRule,
  persistenceV2Rule,
  rendererV2Rule,
  insightsV2Rule,
  schemaPatternRule,
  schemaMarkRule,
  rawHtmlRule,
  pageFallbackRule,
];
