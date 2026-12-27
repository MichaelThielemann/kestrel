import { isRecord } from "./guards.ts";
import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { configuredModules, finding, localModuleFiles, upgradingDocs } from "./ruleHelpers.ts";

const EFFECTS: ReadonlySet<unknown> = new Set(["none", "read", "write"]);
const PLACEHOLDER = "<arg>";

function descriptionsOf(definition: {
  describe?: (instance: unknown) => unknown;
}): Record<string, unknown> | undefined {
  if (definition.describe === undefined) return undefined;
  try {
    const result = definition.describe(undefined);
    return isRecord(result) ? result : undefined;
  } catch {
    return undefined;
  }
}

function effectOf(description: unknown): unknown {
  if (isRecord(description)) return description.effect;
  if (typeof description !== "function") return undefined;
  try {
    const result: unknown = Reflect.apply(description, undefined, [PLACEHOLDER]);
    return isRecord(result) ? result.effect : undefined;
  } catch {
    return undefined;
  }
}

/** `steps/effect`: a step of one of the project's own modules whose `describe()` entry declares no `effect` counts as a write, and authz-roles refuses to boot a pipeline an HTTP trigger runs in which a caller without an identity reaches such a step. */
export const stepEffectRule: Rule = {
  id: "steps/effect",
  since: "7.0.0",
  check(ctx) {
    const files = new Map(localModuleFiles(ctx));
    const findings: Finding[] = [];
    for (const mod of configuredModules(ctx.project.input)) {
      const file = files.get(mod.name);
      if (file === undefined) continue;
      const prefix = mod.name.split("/")[0] ?? mod.name;
      for (const [key, description] of Object.entries(descriptionsOf(mod) ?? {})) {
        const effect = effectOf(description);
        if (EFFECTS.has(effect)) continue;
        const step = `${prefix}.${key}`;
        findings.push(
          finding(
            `steps/effect:${step}`,
            "steps/effect",
            effect === undefined
              ? `step "${step}" declares no effect; it counts as a write, and authz-roles refuses to boot a pipeline an HTTP trigger runs in which a caller without an identity reaches it`
              : `step "${step}" declares effect ${JSON.stringify(effect)}; boot refuses any value but "none", "read" and "write"`,
            'add effect to its describe() entry: "none" when it touches nothing beyond the context, "read" when it reads stored state, "write" when it changes state or makes something else change it',
            { module: mod.name, file },
            undefined,
            upgradingDocs("steps-effect"),
            effect === undefined ? "warning" : "error",
          ),
        );
      }
    }
    return findings;
  },
};
