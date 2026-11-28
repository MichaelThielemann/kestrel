import type { LoadIssue, Rule } from "./plugin.ts";

/** The versions a run names as the project's starting point; a rule with `since` is filtered only against the one that applies to it. */
export interface RuleRange {
  /** The kestrel version the project comes from (`--from`), compared with a built-in rule's `since`. */
  from?: string;
  /** The host package version the project comes from (`--from-host`), compared with a plugin rule's `since`. */
  fromHost?: string;
}

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

function parts(version: string): [number, number, number] | undefined {
  const match = VERSION_RE.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function isPlainVersion(version: string): boolean {
  return parts(version) !== undefined;
}

function below(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/**
 * Keeps the rules that apply to a project coming from `from`: every rule without `since`, and a rule
 * with `since` only while `from` is below it. Without `from` every rule stays. A `since` that is not
 * a plain version keeps its rule and becomes an issue naming `owner`.
 */
export function rulesSince(rules: readonly Rule[], from: string | undefined, owner: string): { rules: Rule[]; issues: LoadIssue[] } {
  const start = from === undefined ? undefined : parts(from);
  const issues: LoadIssue[] = [];
  const kept = rules.filter((rule) => {
    if (rule.since === undefined) return true;
    const since = parts(rule.since);
    if (since === undefined) {
      issues.push({ message: `${owner} rule "${rule.id}" has since "${rule.since}", which is not a version such as 6.0.1; the rule runs on every check` });
      return true;
    }
    return start === undefined || below(start, since);
  });
  return { rules: kept, issues };
}
