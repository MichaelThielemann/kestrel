import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

interface PackageManifest {
  name?: string;
  version?: string;
  license?: unknown;
  licenses?: unknown;
  private?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const ALLOWED = new Set(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "BlueOak-1.0.0"]);
const COPYLEFT_BINARIES = new Set(["LGPL-3.0-or-later"]);
const DUAL_LICENSED: Record<string, string> = { dompurify: "(MPL-2.0 OR Apache-2.0)" };
const COPYLEFT_BINARY_NAMESPACE = "@img/sharp-";

function readManifest(dir: string): PackageManifest {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as PackageManifest;
}

function declaredLicense(manifest: PackageManifest): string | undefined {
  if (typeof manifest.license === "string") return manifest.license;
  if (typeof manifest.license === "object" && manifest.license !== null && "type" in manifest.license) {
    const type = manifest.license.type;
    return typeof type === "string" ? type : undefined;
  }
  return undefined;
}

function missingLicenseProblem(manifest: PackageManifest): string {
  return Array.isArray(manifest.licenses)
    ? 'uses the deprecated "licenses" array instead of "license"'
    : "declares no license";
}

function conjuncts(expression: string): string[] {
  const bare = expression.replace(/^\((.*)\)$/, "$1");
  return bare.split(" AND ").map((part) => part.trim());
}

/** Returns why a package's license is not allowed, or `null` when it is. */
export function licenseProblem(name: string, license: string | undefined): string | null {
  if (license === undefined || license.trim() === "") return "declares no license";
  if (conjuncts(license).every((part) => ALLOWED.has(part))) return null;
  if (DUAL_LICENSED[name] === license) return null;
  if (
    name.startsWith(COPYLEFT_BINARY_NAMESPACE) &&
    conjuncts(license).every((part) => ALLOWED.has(part) || COPYLEFT_BINARIES.has(part))
  ) {
    return null;
  }
  return `has the license ${JSON.stringify(license)}, which is not on the allowlist`;
}

function locate(fromDir: string, name: string): string | undefined {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const nested = join(dir, "node_modules", name);
    if (existsSync(join(nested, "package.json"))) return realpathSync(nested);
    if (basename(dir) === "node_modules" && existsSync(join(dir, name, "package.json")))
      return realpathSync(join(dir, name));
    if (dirname(dir) === dir) return undefined;
  }
}

function workspacePatterns(root: string): string[] {
  const file = join(root, "pnpm-workspace.yaml");
  if (!existsSync(file)) return [];
  const patterns: string[] = [];
  let inPackages = false;
  for (const line of readFileSync(file, "utf-8").split("\n")) {
    if (/^packages:\s*$/.test(line)) inPackages = true;
    else if (/^\S/.test(line)) inPackages = false;
    else {
      const entry = inPackages ? /^\s+-\s+["']?([^"'#\s]+)["']?\s*(#.*)?$/.exec(line) : null;
      if (entry?.[1]) patterns.push(entry[1]);
    }
  }
  return patterns;
}

/** Directories of the workspace packages: the repository root and every folder `pnpm-workspace.yaml` lists. */
export function workspaceDirs(root: string): string[] {
  const dirs = [root];
  for (const pattern of workspacePatterns(root)) {
    if (pattern.endsWith("/*")) {
      const parent = join(root, pattern.slice(0, -2));
      if (!existsSync(parent)) continue;
      dirs.push(...readdirSync(parent).map((entry) => join(parent, entry)));
    } else {
      dirs.push(join(root, pattern));
    }
  }
  return dirs.filter((dir) => existsSync(join(dir, "package.json")));
}

/**
 * Walks the production dependencies (`dependencies` and `optionalDependencies`) of every
 * published workspace package through `node_modules` and reports each third-party package
 * whose license is missing or not allowed. An optional dependency that is not installed is skipped.
 */
export function licenseProblems(root: string): string[] {
  const workspace = workspaceDirs(root).map((dir) => ({ dir, manifest: readManifest(dir) }));
  const firstParty = new Set(workspace.flatMap(({ manifest }) => (manifest.name ? [manifest.name] : [])));
  const roots = workspace.filter(({ manifest }) => manifest.private !== true && manifest.name);
  const problems: string[] = [];
  const seen = new Set<string>();
  const queue: { dir: string; trail: string[] }[] = roots.map(({ dir, manifest }) => ({
    dir: realpathSync(dir),
    trail: [manifest.name ?? ""],
  }));

  for (let next = queue.shift(); next; next = queue.shift()) {
    const manifest = readManifest(next.dir);
    const wanted = [
      ...Object.keys(manifest.dependencies ?? {}).map((name) => ({ name, optional: false })),
      ...Object.keys(manifest.optionalDependencies ?? {}).map((name) => ({ name, optional: true })),
    ];
    for (const { name, optional } of wanted) {
      if (firstParty.has(name)) continue;
      const dir = locate(next.dir, name);
      if (dir === undefined) {
        if (!optional) problems.push(`${name} is not installed (via ${next.trail.join(" > ")})`);
        continue;
      }
      if (seen.has(dir)) continue;
      seen.add(dir);
      const dependency = readManifest(dir);
      const trail = [...next.trail, `${name}@${dependency.version ?? "?"}`];
      const license = declaredLicense(dependency);
      const problem =
        license === undefined && dependency.licenses !== undefined
          ? missingLicenseProblem(dependency)
          : licenseProblem(dependency.name ?? name, license);
      if (problem) problems.push(`${name}@${dependency.version ?? "?"} ${problem} (via ${trail.join(" > ")})`);
      queue.push({ dir, trail });
    }
  }
  return problems;
}
