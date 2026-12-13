import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { breakingEntries, unreleasedSection, UNFROZEN_FILES } from "./contractSurface.ts";

const EXPORT_SECTIONS = ["exports", "publishConfig.exports"] as const;
const DESCRIPTIVE = new Set(["summary", "description", "title"]);

/** One area of the public surface, and what differs in it from the last tag to the working tree. */
export interface SurfaceChange {
  area: string;
  removed: string[];
  changed: string[];
  added: string[];
}

export interface ApiSurfaceReport {
  /** The tag the working tree is compared with, or null when the repository has none. */
  tag: string | null;
  changes: SurfaceChange[];
  /** Every removed or changed entry, one line each. */
  incompatible: string[];
  /** Why the changes are accepted (a major bump, an entry under `### Breaking`), or null when they are not or there are none. */
  accepted: string | null;
  /** Lines that fail the check. */
  errors: string[];
  /** Lines that only inform. */
  notices: string[];
}

interface Source {
  read(path: string): string | null;
  list(dir: string): string[];
}

function git(repo: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

/** The newest release tag reachable from HEAD, or null when there is none. */
export function lastTag(repo: string): string | null {
  const out = git(repo, ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"]);
  return out === null || out.trim() === "" ? null : out.trim();
}

function tagSource(repo: string, tag: string): Source {
  return {
    read: (path) => git(repo, ["show", `${tag}:${path}`]),
    list: (dir) => (git(repo, ["ls-tree", "--name-only", tag, `${dir}/`]) ?? "").split("\n").filter((line) => line !== "").map((line) => line.slice(dir.length + 1)),
  };
}

function treeSource(repo: string): Source {
  return {
    read: (path) => (existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8") : null),
    list: (dir) => (existsSync(join(repo, dir)) ? readdirSync(join(repo, dir)) : []),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

function named(items: unknown[]): items is Array<Record<string, unknown> & { name: string }> {
  return items.length > 0 && items.every((item) => isRecord(item) && typeof item.name === "string");
}

/**
 * Flattens JSON to path-to-value entries. An array of objects with a `name` is keyed by that name; any other array is
 * a set of its elements. `skipLeaf` leaves out text that is not part of the surface.
 */
export function flatten(value: unknown, skipLeaf: (path: string, key: string) => boolean = () => false, path = "", out: Map<string, string> = new Map()): Map<string, string> {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    if (named(items)) {
      for (const item of items) flatten(item, skipLeaf, `${path}[${item.name}]`, out);
    } else {
      for (const item of items) out.set(`${path}[]=${JSON.stringify(item)}`, "");
    }
  } else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === "string" && skipLeaf(path, key)) continue;
      flatten(child, skipLeaf, path === "" ? key : `${path}.${key}`, out);
    }
  } else {
    out.set(path, JSON.stringify(value));
  }
  return out;
}

function compare(area: string, before: Map<string, string>, after: Map<string, string>): SurfaceChange {
  const removed: string[] = [];
  const changed: string[] = [];
  const added: string[] = [];
  for (const [key, value] of before) {
    const now = after.get(key);
    if (now === undefined) removed.push(key);
    else if (now !== value) changed.push(key);
  }
  for (const key of after.keys()) if (!before.has(key)) added.push(key);
  return { area, removed: removed.sort(), changed: changed.sort(), added: added.sort() };
}

function isVersionLeaf(path: string, key: string): boolean {
  return key === "version" && (path === "core" || /^modules\[[^\]]+\]$/.test(path));
}

function skipText(path: string, key: string): boolean {
  return DESCRIPTIVE.has(key) || isVersionLeaf(path, key);
}

function packageNames(source: Source): string[] {
  return source.list("packages").filter((dir) => source.read(`packages/${dir}/package.json`) !== null).sort();
}

function exportsOf(source: Source): Map<string, string> {
  const out = new Map<string, string>();
  for (const dir of packageNames(source)) {
    const manifest = parse(source.read(`packages/${dir}/package.json`));
    for (const section of EXPORT_SECTIONS) {
      const map = section.split(".").reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), manifest);
      if (map === undefined) continue;
      flatten(map, () => false, `${dir} ${section}`, out);
    }
    out.set(`${dir} package`, "");
  }
  return out;
}

function printed(file: string, text: string): string {
  const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  return ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed }).printFile(parsed);
}

function isContractFile(file: string): boolean {
  return file.endsWith(".ts") && !UNFROZEN_FILES.includes(file) && (file.endsWith(".contract.test.ts") || !file.endsWith(".test.ts"));
}

function contractsOf(source: Source): Map<string, string> {
  const out = new Map<string, string>();
  for (const file of source.list("packages/contracts/src").filter(isContractFile)) {
    const text = source.read(`packages/contracts/src/${file}`);
    if (text !== null) out.set(file, printed(file, text));
  }
  return out;
}

function jsonFile(source: Source, path: string): Map<string, string> {
  return flatten(parse(source.read(path)), skipText);
}

function typescriptVersion(source: Source): string | null {
  const surface = parse(source.read("packages/contracts/surface.json"));
  return isRecord(surface) && typeof surface.typescript === "string" ? surface.typescript : null;
}

function majorOf(source: Source): number | null {
  const manifest = parse(source.read("packages/core/package.json"));
  const version = isRecord(manifest) ? manifest.version : undefined;
  const match = typeof version === "string" ? /^(\d+)\./.exec(version) : null;
  return match?.[1] === undefined ? null : Number(match[1]);
}

const SHOWN_ADDITIONS = 5;

function additions(change: SurfaceChange): string {
  const shown = change.added.slice(0, SHOWN_ADDITIONS).join("; ");
  const more = change.added.length > SHOWN_ADDITIONS ? `; and ${change.added.length - SHOWN_ADDITIONS} more` : "";
  return `${change.area}: ${change.added.length} added (additive, allowed in a minor release): ${shown}${more}`;
}

function describeChange(change: SurfaceChange): string[] {
  const lines: string[] = [];
  for (const [verb, keys] of [["removed", change.removed], ["changed", change.changed]] as const) {
    for (const key of keys) lines.push(`${change.area}: ${verb} ${key}`);
  }
  return lines;
}

/**
 * Compares the export maps of the packages, the contract files under `packages/contracts/src`, `examples/minimal/manifest.json`
 * and `examples/minimal/openapi.json` of the working tree in `repo` with the newest release tag. A removed or changed
 * entry is an error unless the core's major version is higher than the tag's or `## Unreleased` of `CHANGELOG.md`
 * carries a `### Breaking` entry; an added entry only gets a notice, as does any change to the files when the
 * TypeScript version recorded in `surface.json` changed too.
 */
export function checkApiSurface(repo: string): ApiSurfaceReport {
  const tag = lastTag(repo);
  if (tag === null) return { tag: null, changes: [], incompatible: [], accepted: null, errors: [], notices: ["no release tag is reachable from HEAD; nothing to compare with"] };
  const before = tagSource(repo, tag);
  const after = treeSource(repo);
  const changes = [
    compare("package export maps", exportsOf(before), exportsOf(after)),
    compare("packages/contracts/src", contractsOf(before), contractsOf(after)),
    compare("examples/minimal/manifest.json", jsonFile(before, "examples/minimal/manifest.json"), jsonFile(after, "examples/minimal/manifest.json")),
    compare("examples/minimal/openapi.json", jsonFile(before, "examples/minimal/openapi.json"), jsonFile(after, "examples/minimal/openapi.json")),
  ].filter((change) => change.removed.length + change.changed.length + change.added.length > 0);
  const incompatible = changes.flatMap(describeChange);
  const notices = changes.filter((change) => change.added.length > 0).map(additions);
  const contractChange = changes.find((change) => change.area === "packages/contracts/src");
  const toolchain = [typescriptVersion(before), typescriptVersion(after)];
  if (contractChange !== undefined && toolchain[0] !== null && toolchain[1] !== null && toolchain[0] !== toolchain[1]) {
    notices.push(`packages/contracts/surface.json moved from TypeScript ${toolchain[0] ?? ""} to ${toolchain[1] ?? ""} and packages/contracts/src changed too; contracts:freeze --toolchain cannot tell a real change from a different print, so review the contract diff since ${tag}`);
  }
  if (incompatible.length === 0) return { tag, changes, incompatible, accepted: null, errors: [], notices };
  const was = majorOf(before);
  const now = majorOf(after);
  if (was !== null && now !== null && now > was) return { tag, changes, incompatible, accepted: `the major version of packages/core is ${now}, the tag ${tag} has ${was}`, errors: [], notices };
  const changelogPath = join(repo, "CHANGELOG.md");
  const breaking = existsSync(changelogPath) ? breakingEntries(unreleasedSection(readFileSync(changelogPath, "utf8"))) : null;
  if (breaking !== null) return { tag, changes, incompatible, accepted: "## Unreleased in CHANGELOG.md has a ### Breaking entry", errors: [], notices };
  return {
    tag,
    changes,
    incompatible,
    accepted: null,
    errors: [
      ...incompatible.map((line) => `${line} since ${tag}`),
      `these changes break consumers of ${tag}: bump the major version in packages/core/package.json, or list them under ### Breaking in ## Unreleased of CHANGELOG.md`,
    ],
    notices,
  };
}
