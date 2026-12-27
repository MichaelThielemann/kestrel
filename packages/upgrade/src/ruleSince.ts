import type { Rule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { ENGINE_MAJOR, upgradingDocs } from "./ruleHelpers.ts";

/** The versions a run names as the project's starting point; a rule with `since` is filtered only against the one that applies to it. */
export interface RuleRange {
  /** The kestrel version the project comes from (`--from`), compared with a built-in rule's `since`. */
  from?: string;
  /** The host package version the project comes from (`--from-host`), compared with a plugin rule's `since`. */
  fromHost?: string;
}

interface Version {
  core: [number, number, number];
  prerelease: boolean;
}

/** A warning about a starting version or a `since`, with `cause` naming what it is about so its finding id stays stable. */
export interface RangeWarning {
  cause: string;
  message: string;
}

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

function parse(version: string): Version | undefined {
  const match = VERSION_RE.exec(version);
  return match
    ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] !== undefined }
    : undefined;
}

/** True for `<major>.<minor>.<patch>` with an optional prerelease suffix, the form `--from` and `--from-host` take. */
export function isFromVersion(version: string): boolean {
  return parse(version) !== undefined;
}

function below(from: Version, since: Version): boolean {
  for (let i = 0; i < 3; i++) if (from.core[i] !== since.core[i]) return from.core[i]! < since.core[i]!;
  return from.prerelease;
}

/** Whether version `from` is below version `than`, a prerelease below its release; `false` when either is not a plain version, so a caller that asks "is the project older" treats an unreadable start as not older. */
export function versionBelow(from: string, than: string): boolean {
  const a = parse(from);
  const b = parse(than);
  return a !== undefined && b !== undefined && below(a, b);
}

/**
 * Keeps the rules that apply to a project coming from `from`: every rule without `since`, and a rule
 * with `since` only while `from` is below it (a prerelease is below its release). Without `from`
 * every rule stays. A `since` that is not a plain `<major>.<minor>.<patch>` keeps its rule and
 * becomes a warning naming `owner`.
 */
export function rulesSince(
  rules: readonly Rule[],
  from: string | undefined,
  owner: string,
): { rules: Rule[]; warnings: RangeWarning[] } {
  const start = from === undefined ? undefined : parse(from);
  const warnings: RangeWarning[] = [];
  const kept = rules.filter((rule) => {
    if (rule.since === undefined) return true;
    const since = parse(rule.since);
    if (since === undefined || since.prerelease) {
      warnings.push({
        cause: `since:${rule.id}`,
        message: `${owner} rule "${rule.id}" has since "${rule.since}", which is not a version such as 6.0.1; the rule runs on every check`,
      });
      return true;
    }
    return start === undefined || below(start, since);
  });
  return { rules: kept, warnings };
}

/** The warnings about the starting versions themselves: a `--from` above this engine's major, a `--from-host` without a host plugin to apply it to. */
export function rangeWarnings(range: RuleRange, hasPlugin: boolean): RangeWarning[] {
  const warnings: RangeWarning[] = [];
  const from = range.from === undefined ? undefined : parse(range.from);
  if (from !== undefined && from.core[0] > ENGINE_MAJOR)
    warnings.push({
      cause: "from-major",
      message: `--from ${range.from} names a major above this engine's ${ENGINE_MAJOR}; run the CLI of that major instead`,
    });
  if (range.fromHost !== undefined && !hasPlugin)
    warnings.push({
      cause: "from-host-unused",
      message: `--from-host ${range.fromHost} has no effect: no host plugin owns this project`,
    });
  return warnings;
}

/** An `upgrade/from` warning finding. */
export function fromWarningFinding({ cause, message }: RangeWarning): Finding {
  return {
    id: `upgrade/from:${cause}`,
    rule: "upgrade/from",
    severity: "warning",
    tier: "source",
    where: {},
    message,
    suggestion: "check the --from, --from-host and since values",
    fix: { kind: "none" },
    docs: upgradingDocs("updating-within-a-major"),
  };
}
