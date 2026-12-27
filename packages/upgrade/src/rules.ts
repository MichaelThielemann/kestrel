import { readFileSync } from "node:fs";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { BACKEND_PACKAGE_NAMES } from "./backendPackages.ts";
import { isRecord } from "./guards.ts";
import { removeDependency, setDependencyRange } from "./packageJson.ts";
import type { Rule, SourceRule } from "./plugin.ts";
import type { Edit, Finding } from "./report.ts";
import { ENGINE_MAJOR, finding, KESTREL_RANGE, packageJsonPath, pluginKindOf, upgradingDocs } from "./ruleHelpers.ts";
import { DELIVERY_INDEX_RULES } from "./ruleDeliveryIndexes.ts";
import { emitsRule, eventPayloadRule } from "./ruleEmitsEvents.ts";
import { HARDENING_RULES } from "./ruleHardening.ts";
import { INFO_RULES } from "./ruleInfo.ts";
import { mediaRules } from "./ruleMedia.ts";
import { kestrelBinariesRule } from "./ruleBinaries.ts";
import { queueOfferRule } from "./ruleQueueOffer.ts";
import { SITE_PATH_RULES } from "./ruleSitePaths.ts";
import { zodDescribeOrderRule } from "./ruleZod.ts";
import { JUMP_RULES } from "./jumpRules.ts";

function kestrelDependencyRanges(
  source: string,
): Array<{ map: "dependencies" | "devDependencies" | "peerDependencies"; name: string; range: string }> {
  const pkg = boundaryCast<unknown>(JSON.parse(source), "json");
  const out: Array<{ map: "dependencies" | "devDependencies" | "peerDependencies"; name: string; range: string }> = [];
  if (!isRecord(pkg)) return out;
  for (const map of ["dependencies", "devDependencies", "peerDependencies"] as const) {
    const value = pkg[map];
    if (!isRecord(value)) continue;
    for (const [name, range] of Object.entries(value)) {
      if (typeof range === "string" && BACKEND_PACKAGE_NAMES.includes(name)) out.push({ map, name, range });
    }
  }
  return out;
}

type RangeVerdict = "current" | "unreadable" | "outdated" | "pinned-old";

function majorOf(range: string): number | undefined {
  const match = /(\d+)(?:\.(?:\d+|[xX*]))?(?:\.(?:\d+|[xX*]))?/.exec(range);
  return match ? Number(match[1]) : undefined;
}

function simpleRangeVerdict(range: string): RangeVerdict {
  const joined = range.replace(/(<=?|>=?|=)\s+(?=\d)/g, "$1");
  const lower = joined.split(/\s+/).filter((token) => token !== "" && !token.startsWith("<"));
  const first = lower[0];
  return first !== undefined && majorOf(first) === ENGINE_MAJOR ? "current" : "outdated";
}

function embeddedVerdict(range: string): RangeVerdict {
  const full = /(\d+)\.\d+\.\d+/.exec(range);
  if (full !== null) return Number(full[1]) === ENGINE_MAJOR ? "current" : "pinned-old";
  let candidate: string;
  if (range.startsWith("npm:")) {
    const at = range.lastIndexOf("@");
    if (at <= "npm:".length) return "unreadable";
    candidate = range.slice(at + 1);
  } else {
    const tail = range.slice(Math.max(range.lastIndexOf("/"), range.lastIndexOf("#")) + 1);
    const semver = /#semver:(.+)$/.exec(range);
    const short = semver === null ? /(?:^|[-@])v?(\d+)(?:\.(?:\d+|[xX*]))*(?![\w])/.exec(tail) : null;
    if (semver !== null) candidate = semver[1] ?? "";
    else if (short === null) return "unreadable";
    else candidate = short[1] ?? "";
  }
  if (!/\d/.test(candidate)) return "unreadable";
  return simpleRangeVerdict(candidate) === "current" ? "current" : "pinned-old";
}

function alternativeVerdict(alternative: string): RangeVerdict {
  const range = alternative.trim();
  if (/^(?:link|workspace|catalog):/.test(range) || !/\d/.test(range)) return "unreadable";
  if (range.includes(":") || /^[\w.-]+\/[\w.-]+(?:#.*)?$/.test(range)) return embeddedVerdict(range);
  return simpleRangeVerdict(range);
}

function rangeVerdict(range: string): RangeVerdict {
  const verdicts = range.split("||").map(alternativeVerdict);
  if (verdicts.includes("outdated")) return "outdated";
  if (verdicts.includes("pinned-old")) return "pinned-old";
  return verdicts.every((verdict) => verdict === "unreadable") ? "unreadable" : "current";
}

function acceptableRange(range: string): boolean {
  const verdict = rangeVerdict(range);
  return verdict === "current" || verdict === "unreadable";
}

function pinnedOldFinding(pkgFile: string, name: string, range: string): Finding {
  return finding(
    `deps/kestrel-range:${name}`,
    "deps/kestrel-range",
    `${name} is at ${range}, which pins another major through an alias, a tarball or a repository reference`,
    `point ${name} at a ${ENGINE_MAJOR}.x release`,
    { file: pkgFile, module: name },
    undefined,
    upgradingDocs("deps-kestrel-range"),
  );
}

const CLI_PACKAGE = "@michaelthielemann/kestrel-cli";

type DependencyBlock = "dependencies" | "devDependencies";

function blockEntry(pkg: unknown, block: DependencyBlock, name: string): string | undefined {
  if (!isRecord(pkg)) return undefined;
  const value = pkg[block];
  if (!isRecord(value)) return undefined;
  const range = value[name];
  return typeof range === "string" ? range : undefined;
}

function cliPackageFinding(
  pkgFile: string,
  source: string,
  hasKestrel: boolean,
  pluginKind: string | undefined,
): Finding | undefined {
  const pkg = boundaryCast<unknown>(JSON.parse(source), "json");
  const target: DependencyBlock = pluginKind === undefined ? "dependencies" : "devDependencies";
  const other: DependencyBlock = target === "dependencies" ? "devDependencies" : "dependencies";
  const inTarget = blockEntry(pkg, target, CLI_PACKAGE);
  const inOther = blockEntry(pkg, other, CLI_PACKAGE);
  if (inTarget === undefined && inOther === undefined && !hasKestrel && pluginKind === undefined) return undefined;
  const pinned = [inTarget, inOther].find((range) => range !== undefined && rangeVerdict(range) === "pinned-old");
  if (pinned !== undefined) return pinnedOldFinding(pkgFile, CLI_PACKAGE, pinned);
  const edits: Edit[] = [];
  const keptRange = inTarget === undefined && inOther !== undefined && acceptableRange(inOther) ? inOther : undefined;
  if (inTarget === undefined || !acceptableRange(inTarget))
    edits.push(setDependencyRange(pkgFile, source, target, CLI_PACKAGE, keptRange ?? KESTREL_RANGE));
  if (inOther !== undefined) {
    const removed = removeDependency(pkgFile, source, other, CLI_PACKAGE);
    if (removed !== undefined) edits.push(removed);
  }
  if (edits.length === 0) return undefined;
  const why =
    pluginKind === undefined
      ? "its `kestrel` command starts the server, so production installs need it"
      : `the host plugin "${pluginKind}" starts the server, so the command is a development tool here`;
  const bothBlocks = inTarget !== undefined && acceptableRange(inTarget) && inOther !== undefined;
  const message =
    inTarget === undefined && inOther === undefined
      ? `${CLI_PACKAGE} is missing; the kestrel command lives in that package from 6.0.0`
      : bothBlocks
        ? `${CLI_PACKAGE} is listed in both ${target} and ${other}`
        : inTarget === undefined
          ? `${CLI_PACKAGE} is in ${other}, not ${target}`
          : `${CLI_PACKAGE} is at ${inTarget}, not a ${ENGINE_MAJOR}.x range`;
  const suggestion = bothBlocks
    ? `remove ${CLI_PACKAGE} from ${other} (${why})`
    : keptRange === undefined
      ? `set ${CLI_PACKAGE} to "${KESTREL_RANGE}" in ${target} (${why})`
      : `move ${CLI_PACKAGE} (${keptRange}) to ${target} (${why})`;
  return finding(
    `deps/kestrel-range:${CLI_PACKAGE}`,
    "deps/kestrel-range",
    message,
    suggestion,
    { file: pkgFile, module: CLI_PACKAGE },
    edits,
    upgradingDocs("deps-kestrel-range"),
  );
}

export const kestrelRangeRule: SourceRule = {
  id: "deps/kestrel-range",
  needs: "source",
  check(ctx) {
    const pkgFile = packageJsonPath(ctx);
    const source = ctx.readFile(pkgFile);
    if (source === undefined) return [];
    const findings: Finding[] = [];
    const ranges = kestrelDependencyRanges(source);
    for (const dep of ranges) {
      if (dep.name === CLI_PACKAGE && dep.map !== "peerDependencies") continue;
      if (acceptableRange(dep.range)) continue;
      if (rangeVerdict(dep.range) === "pinned-old") {
        findings.push(pinnedOldFinding(pkgFile, dep.name, dep.range));
        continue;
      }
      const edit = setDependencyRange(pkgFile, source, dep.map, dep.name, KESTREL_RANGE);
      findings.push(
        finding(
          `deps/kestrel-range:${dep.name}`,
          "deps/kestrel-range",
          `${dep.name} is at ${dep.range}, not a ${ENGINE_MAJOR}.x range`,
          `set ${dep.name} to "${KESTREL_RANGE}"`,
          { file: pkgFile, module: dep.name },
          [edit],
          upgradingDocs("deps-kestrel-range"),
        ),
      );
    }
    const hasKestrel = ranges.some((dep) => dep.map !== "peerDependencies");
    const cli = cliPackageFinding(pkgFile, source, hasKestrel, pluginKindOf(ctx));
    if (cli !== undefined) findings.push(cli);
    return findings;
  },
};

/**
 * The rules that run on every check, whatever major the project comes from: each reports something a
 * project can still get wrong on the current major, which boot alone does not report or fix.
 */
export const STANDING_RULES: readonly Rule[] = [
  kestrelRangeRule,
  zodDescribeOrderRule,
  kestrelBinariesRule,
  emitsRule,
  eventPayloadRule,
  queueOfferRule,
  ...mediaRules,
  ...SITE_PATH_RULES,
  ...DELIVERY_INDEX_RULES,
  ...HARDENING_RULES,
  ...INFO_RULES,
];

/** Every built-in rule: the standing rules and the jump rules for the next major. */
export const DEFAULT_RULES: readonly Rule[] = [...STANDING_RULES, ...JUMP_RULES];

export function readFileOrUndefined(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}
