import { cronSyntaxProblems } from "@michaelthielemann/kestrel";
import { objectProperty } from "./ast.ts";
import { configFiles, literalText, objectsWithProperty, positionOf, startOf } from "./configLiterals.ts";
import type { SourceRule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, upgradingDocs } from "./ruleHelpers.ts";

/**
 * `cron/syntax`: a cron trigger in `kestrel.config.*` whose expression leaves the documented syntax (decimal numbers,
 * `a-b` ranges, at most one `/step`). 6.x reads such an expression differently and boots; 7.0 refuses it with
 * `invalid-trigger`. The core check names every part, so the rule neither copies nor extends it. No fix: the intended
 * expression is the project's decision, for `-30` may have meant `0-30` or something else.
 */
export const cronSyntaxRule: SourceRule = {
  id: "cron/syntax",
  needs: "source",
  since: "7.0.0",
  check(ctx) {
    const findings: Finding[] = [];
    for (const config of configFiles(ctx)) {
      for (const trigger of objectsWithProperty(config.root, "cron")) {
        const expression = literalText(objectProperty(trigger, "cron"));
        const pipeline = literalText(objectProperty(trigger, "pipeline"));
        if (expression === undefined || pipeline === undefined) continue;
        const { line, column } = positionOf(config.source, startOf(trigger));
        cronSyntaxProblems(expression).forEach((problem, index) => {
          findings.push(
            finding(
              `cron/syntax:${config.relativePath}:${line}:${index}`,
              "cron/syntax",
              `the cron trigger for pipeline "${pipeline}" has the expression "${expression}", which leaves the documented syntax: ${problem}; 6.x reads it differently and boots, 7.0 fails the boot with invalid-trigger`,
              "write the expression you mean in decimal numbers, a-b ranges and at most one /step per entry; 6.x read -30 as 0-30, so check what the schedule did before you change it",
              { file: config.file, line, column, pipeline },
              undefined,
              upgradingDocs("cron-syntax"),
            ),
          );
        });
      }
    }
    return findings;
  },
};
