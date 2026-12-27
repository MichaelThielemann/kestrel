import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { configuredModules, finding, localModuleFiles, upgradingDocs } from "./ruleHelpers.ts";

const OLD_CONTRACT = "insights@1";
const USED = 'from 7.0.0 on insights provides "insights@2", and the module fails to load or to boot';
const PROVIDED =
  'from 7.0.0 on readers use "insights@2": the module fails to load, or boots with an older copy of the contracts package and nobody reads what it provides';

/** `contracts/insights-v2`: a module of the project that provides, requires or optionally uses `insights@1`, which insights no longer provides from 7.0.0 on. */
export const insightsV2Rule: Rule = {
  id: "contracts/insights-v2",
  since: "7.0.0",
  check(ctx) {
    const files = new Map(localModuleFiles(ctx));
    const findings: Finding[] = [];
    for (const mod of configuredModules(ctx.project.input)) {
      const file = files.get(mod.name);
      if (file === undefined) continue;
      const uses = [
        ...mod.provides.map((c) => ({ c, how: "provides" })),
        ...mod.requires.map((c) => ({ c, how: "requires" })),
        ...(mod.optional ?? []).map((c) => ({ c, how: "optionally uses" })),
      ].filter(({ c }) => c.name === OLD_CONTRACT);
      for (const { how } of uses) {
        findings.push(
          finding(
            `contracts/insights-v2:${mod.name}:${how}`,
            "contracts/insights-v2",
            `module "${mod.name}" ${how} "${OLD_CONTRACT}"; ${how === "provides" ? PROVIDED : USED}`,
            "rebuild the module against @michaelthielemann/kestrel-contracts 7: import from @michaelthielemann/kestrel-contracts/insights2; a module that provides the contract also fills requestId and reason of a recent failure, maxMs and groups and answers load(), and one that reads it drops ratelimit",
            { module: mod.name, file },
            undefined,
            upgradingDocs("contracts-insights-v2"),
          ),
        );
      }
    }
    return findings;
  },
};
