import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { configuredModules, finding, localModuleFiles, upgradingDocs } from "./ruleHelpers.ts";

const OLD_CONTRACT = "renderer@1";

/** `contracts/renderer-v2`: a module of the project that provides, requires or optionally uses `renderer@1`, which delivery-static no longer requires from 7.0.0 on. */
export const rendererV2Rule: Rule = {
  id: "contracts/renderer-v2",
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
            `contracts/renderer-v2:${mod.name}:${how}`,
            "contracts/renderer-v2",
            `module "${mod.name}" ${how} "${OLD_CONTRACT}"; from 7.0.0 on delivery-static requires "renderer@2" and boot fails with a missing provider`,
            'rebuild the module against @michaelthielemann/kestrel-contracts 7: import from @michaelthielemann/kestrel-contracts/renderer2 and wrap a rendered result in { kind: "rendered", ... }',
            { module: mod.name, file },
            undefined,
            upgradingDocs("contracts-renderer-v2"),
          ),
        );
      }
    }
    return findings;
  },
};
