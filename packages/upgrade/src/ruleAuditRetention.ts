import { isAstNode, objectProperty, objectPropertyNodes, propertyKeyName, stringValue, type AstNode } from "./ast.ts";
import { arrayItems, configFiles, positionOf, startOf, type ConfigFile } from "./configLiterals.ts";
import { moduleListArray, setModuleConfigProperties } from "./edits.ts";
import type { SourceRule } from "./plugin.ts";
import type { AskFix, Finding } from "./report.ts";
import { finding, upgradingDocs } from "./ruleHelpers.ts";
import { useToken } from "./useToken.ts";

const RULE_ID = "audit/retention-days";
const MODULE_TOKEN = "audit-persistence";

/** The number of days `--yes` writes: long enough that the first `audit.prune` on 7.0 removes nothing a 6.x project still keeps. */
export const YES_RETENTION_DAYS = "3650";

interface Candidate {
  entry: AstNode;
  use: string;
  occurrence: number;
  index: number;
}

function entriesWithoutRetention(config: ConfigFile): Candidate[] {
  const array = moduleListArray(config.source);
  if (array === undefined) return [];
  const seen = new Map<string, number>();
  const out: Candidate[] = [];
  let total = 0;
  for (const entry of arrayItems(array)) {
    if (entry.type !== "ObjectExpression") continue;
    const use = stringValue(objectProperty(entry, "use"));
    if (use === undefined || useToken(use) !== MODULE_TOKEN) continue;
    const occurrence = seen.get(use) ?? 0;
    seen.set(use, occurrence + 1);
    const index = total;
    total += 1;
    const settings = objectProperty(entry, "config");
    if (settings !== undefined) {
      if (settings.type !== "ObjectExpression") continue;
      const members = Array.isArray(settings.properties) ? settings.properties : [];
      if (members.some((member) => isAstNode(member) && member.type !== "ObjectProperty")) continue;
      if (objectPropertyNodes(settings).some((property) => propertyKeyName(property) === "retentionDays")) continue;
    }
    out.push({ entry, use, occurrence, index });
  }
  return out;
}

function wholeDays(answer: string): string | undefined {
  const trimmed = answer.trim();
  return /^[1-9]\d{0,8}$/.test(trimmed) ? trimmed : undefined;
}

/**
 * `audit/retention-days`: an `audit-persistence` entry of `kestrel.config.*` whose `config` has no `retentionDays`.
 * 6.x keeps every audit entry then; 7.0 defaults to 90 days, so the next `audit.prune` deletes what is older. The
 * rule asks for a number of days and writes it, also when it is 90, so the default never applies unnoticed; `--yes`
 * writes {@link YES_RETENTION_DAYS}. An entry that has the key, or a module that is not in the list, gives no finding.
 */
export const auditRetentionRule: SourceRule = {
  id: RULE_ID,
  needs: "source",
  since: "7.0.0",
  check(ctx) {
    const findings: Finding[] = [];
    for (const config of configFiles(ctx)) {
      for (const { entry, use, occurrence, index } of entriesWithoutRetention(config)) {
        const question = `retention-days:${config.relativePath}:${index}`;
        const { line, column } = positionOf(config.source, startOf(entry));
        const where = { file: config.file, line, column, module: use, path: "retentionDays" };
        const id = `${RULE_ID}:${config.relativePath}:${index}`;
        const answer = ctx.answers.get(question);
        if (answer === undefined) {
          const fix: AskFix = {
            kind: "ask",
            question,
            prompt: "How many days should audit entries be kept? (a whole number of days)",
            choices: [],
            defaultValue: YES_RETENTION_DAYS,
          };
          findings.push({
            id,
            rule: RULE_ID,
            severity: "warning",
            tier: "source",
            where,
            message: `${use} in ${config.relativePath} sets no retentionDays and keeps its audit entries without limit today; from 7.0 the default is 90 days and the next audit.prune deletes every older entry`,
            suggestion: `fix asks for the number of days and writes retentionDays; --yes writes ${YES_RETENTION_DAYS}`,
            fix,
            docs: upgradingDocs("audit-retention-days"),
          });
          continue;
        }
        const days = wholeDays(answer);
        if (days === undefined) {
          findings.push(
            finding(
              id,
              RULE_ID,
              `the answer "${answer}" for retentionDays of ${use} in ${config.relativePath} is not a whole number of days above zero`,
              "answer with a number of days such as 365, or set retentionDays in the config by hand",
              where,
              undefined,
              upgradingDocs("audit-retention-days"),
            ),
          );
          continue;
        }
        const edits = setModuleConfigProperties(config.file, config.source, {
          use,
          assignments: { retentionDays: days },
          occurrence,
        });
        findings.push(
          finding(
            id,
            RULE_ID,
            `${use} in ${config.relativePath} sets no retentionDays; retentionDays: ${days} is written into its config`,
            `from 7.0 audit.prune deletes entries older than ${days} days; lower the value in the config for a shorter retention`,
            where,
            edits,
            upgradingDocs("audit-retention-days"),
            "warning",
          ),
        );
      }
    }
    return findings;
  },
};
