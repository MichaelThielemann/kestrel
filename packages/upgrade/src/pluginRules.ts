import type { LoadIssue, Rule, UpgradePlugin } from "./plugin.ts";
import { rangeWarnings, rulesSince, type RangeWarning, type RuleRange } from "./ruleSince.ts";
import type { SandboxTable } from "./sandbox.ts";
import { collidingSandboxEntries } from "./sandboxTable.ts";

export async function detectPlugin(
  plugins: readonly UpgradePlugin[],
  root: string,
): Promise<{ plugin?: UpgradePlugin; issues: LoadIssue[] }> {
  const issues: LoadIssue[] = [];
  for (const plugin of plugins) {
    try {
      if (await plugin.detect(root)) return { plugin, issues };
    } catch (err) {
      issues.push({
        message: `plugin "${plugin.kind}" detect() threw: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  return { issues };
}

/**
 * Merges a plugin's own `rules` alongside `defaultRules`. A plugin rule id that collides with a
 * built-in one is a load error naming both the id and the plugin, and the merged list excludes that
 * rule — the built-in keeps running under that id, since a plugin needing different behaviour for a
 * built-in rule reaches for a hook (`locateSteps`, `locateModelFields`, `dataModel`, `switchEdits`),
 * never a same-id replacement. `range` then drops the rules whose `since` the project's starting
 * version has already reached: a built-in rule against `range.from`, a plugin rule against
 * `range.fromHost`.
 */
export function mergeRules(
  defaultRules: readonly Rule[],
  plugin: UpgradePlugin | undefined,
  range: RuleRange = {},
): { rules: Rule[]; issues: LoadIssue[]; warnings: RangeWarning[] } {
  const builtInIds = new Set(defaultRules.map((r) => r.id));
  const pluginRules = plugin?.rules ?? [];
  const colliding = pluginRules.filter((r) => builtInIds.has(r.id));
  const issues: LoadIssue[] = colliding.map((r) => ({
    message: `plugin "${plugin?.kind ?? ""}" registers a rule id "${r.id}" that collides with a built-in rule; rename it`,
  }));
  const collidingIds = new Set(colliding.map((r) => r.id));
  const builtIn = rulesSince(defaultRules, range.from, "built-in");
  const own = rulesSince(
    pluginRules.filter((r) => !collidingIds.has(r.id)),
    range.fromHost,
    `plugin "${plugin?.kind ?? ""}"`,
  );
  return {
    rules: [...builtIn.rules, ...own.rules],
    issues,
    warnings: [...rangeWarnings(range, plugin !== undefined), ...builtIn.warnings, ...own.warnings],
  };
}

export function mergeSandboxEntries(plugin: UpgradePlugin): { entries?: SandboxTable; issues: LoadIssue[] } {
  if (plugin.sandbox === undefined) return { issues: [] };
  const colliding = new Set(collidingSandboxEntries(plugin.sandbox));
  const issues: LoadIssue[] = [...colliding].map((key) => ({
    message: `plugin "${plugin.kind}" registers a sandbox entry for "${key}", which a built-in sandbox entry already rewrites; remove it`,
  }));
  return { entries: Object.fromEntries(Object.entries(plugin.sandbox).filter(([key]) => !colliding.has(key))), issues };
}
