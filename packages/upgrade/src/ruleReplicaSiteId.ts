import { isAstNode, objectProperty, objectPropertyNodes, propertyKeyName, stringValue } from "./ast.ts";
import { arrayItems, configFiles, positionOf, startOf } from "./configLiterals.ts";
import { moduleListArray } from "./edits.ts";
import type { SourceRule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, upgradingDocs } from "./ruleHelpers.ts";
import { useToken } from "./useToken.ts";

const RULE_ID = "replication/site-id";

/**
 * `replication/site-id`: a `replication-sqlite` entry of `kestrel.config.*` whose `config` is an object literal
 * without `siteId`. 7.0 requires the key, so the entry fails to boot without it. A `config` that is not an object
 * literal or spreads another object cannot be read and gives no finding. No fix: the value must differ per
 * environment, so only the project can name it.
 */
export const replicaSiteIdRule: SourceRule = {
  id: RULE_ID,
  needs: "source",
  since: "7.0.0",
  check(ctx) {
    const findings: Finding[] = [];
    for (const config of configFiles(ctx)) {
      for (const entry of arrayItems(moduleListArray(config.source))) {
        if (entry.type !== "ObjectExpression") continue;
        const use = stringValue(objectProperty(entry, "use"));
        if (use === undefined || useToken(use) !== "replication-sqlite") continue;
        const settings = objectProperty(entry, "config");
        if (settings !== undefined && settings.type !== "ObjectExpression") continue;
        if (settings !== undefined) {
          const members = Array.isArray(settings.properties) ? settings.properties : [];
          if (members.some((member) => isAstNode(member) && member.type !== "ObjectProperty")) continue;
          if (objectPropertyNodes(settings).some((property) => propertyKeyName(property) === "siteId")) continue;
        }
        const { line, column } = positionOf(config.source, startOf(entry));
        findings.push(
          finding(
            `${RULE_ID}:${config.relativePath}:${line}`,
            RULE_ID,
            `${use} in ${config.relativePath} sets no siteId; 7.0 requires it and the start fails without it`,
            "set siteId in the entry's config to a value that differs for every environment, such as one read from an environment variable that is not part of the blobstore's credentials",
            { file: config.file, line, column, module: "replication/sqlite", path: "siteId" },
            undefined,
            upgradingDocs("replication-sqlite-siteid-is-required"),
            "error",
          ),
        );
      }
    }
    return findings;
  },
};
