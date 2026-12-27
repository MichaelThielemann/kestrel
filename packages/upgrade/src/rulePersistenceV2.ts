import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { configuredModules, finding, localModuleFiles, upgradingDocs } from "./ruleHelpers.ts";

const OLD_CONTRACT = "persistence@1";

/** `contracts/persistence-v2`: a module of the project that requires or optionally uses `persistence@1`, which persistence-sqlite no longer provides from 7.0.0 on. */
export const persistenceV2Rule: Rule = {
  id: "contracts/persistence-v2",
  since: "7.0.0",
  check(ctx) {
    const files = new Map(localModuleFiles(ctx));
    const findings: Finding[] = [];
    for (const mod of configuredModules(ctx.project.input)) {
      const file = files.get(mod.name);
      if (file === undefined) continue;
      const uses = [
        ...mod.requires.map((c) => ({ c, how: "requires" })),
        ...(mod.optional ?? []).map((c) => ({ c, how: "optionally uses" })),
      ].filter(({ c }) => c.name === OLD_CONTRACT);
      for (const { how } of uses) {
        findings.push(
          finding(
            `contracts/persistence-v2:${mod.name}:${how}`,
            "contracts/persistence-v2",
            `module "${mod.name}" ${how} "${OLD_CONTRACT}"; from 7.0.0 on the persistence modules provide "persistence@2" and boot fails with a missing provider`,
            "rebuild the module against @michaelthielemann/kestrel-contracts 7: import PERSISTENCE from @michaelthielemann/kestrel-contracts/persistence2, and a read of `total` from `findMany` needs `withTotal: true`",
            { module: mod.name, file },
            undefined,
            upgradingDocs("contracts-persistence-v2"),
          ),
        );
      }
    }
    return findings;
  },
};
