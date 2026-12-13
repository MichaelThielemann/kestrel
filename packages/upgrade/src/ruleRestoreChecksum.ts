import { objectProperty, stringValue } from "./ast.ts";
import { arrayItems, configFiles, positionOf, startOf } from "./configLiterals.ts";
import { moduleListArray } from "./edits.ts";
import type { SourceRule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, upgradingDocs } from "./ruleHelpers.ts";
import { versionBelow } from "./ruleSince.ts";
import { useToken } from "./useToken.ts";

const RULE_ID = "storage/restore-checksum";
const CHECKSUM_FROM = "6.1.0";
const MODULES: Readonly<Record<string, string>> = {
  "replication-sqlite": "a snapshot or WAL segment",
  "backup-blobstore": "a backup",
};

/**
 * `storage/restore-checksum`: a `replication-sqlite` or `backup-blobstore` entry in the module list of
 * `kestrel.config.*` of a project that comes from before 6.1.0. 6.0 and earlier wrote no checksum next to what they
 * upload, and from 7.0 a restore refuses an object without one, so a start on an empty disk fails to boot. A project
 * that names its start version with `--from` at 6.1.0 or later has written checksums and gets no finding; without
 * `--from` the rule cannot tell and reports. No fix: the remedy is a data step, a new snapshot and backup, or a
 * start on 6.1 first.
 */
export const restoreChecksumRule: SourceRule = {
  id: RULE_ID,
  needs: "source",
  since: "7.0.0",
  check(ctx) {
    if (ctx.from !== undefined && !versionBelow(ctx.from, CHECKSUM_FROM)) return [];
    const findings: Finding[] = [];
    for (const config of configFiles(ctx)) {
      const array = moduleListArray(config.source);
      for (const entry of arrayItems(array)) {
        if (entry.type !== "ObjectExpression") continue;
        const use = stringValue(objectProperty(entry, "use"));
        const token = use === undefined ? undefined : useToken(use);
        const stored = token === undefined ? undefined : MODULES[token];
        if (use === undefined || token === undefined || stored === undefined) continue;
        const { line, column } = positionOf(config.source, startOf(entry));
        findings.push(
          finding(
            `${RULE_ID}:${config.relativePath}:${token}:${line}`,
            RULE_ID,
            `${token} in ${config.relativePath} restores ${stored} only with a checksum from 7.0, and a project from before ${CHECKSUM_FROM} wrote none; a start on an empty disk that finds only objects without one fails to boot, and a restore answers 409`,
            `the linked section names the steps for a project with kestrel-ops, one without it, and one on a disk that is empty at every start; the last moves to ${CHECKSUM_FROM} first`,
            { file: config.file, line, column, module: use },
            undefined,
            upgradingDocs("restores-need-a-checksum"),
            "warning",
          ),
        );
      }
    }
    return findings;
  },
};
