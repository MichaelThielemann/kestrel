import { readFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { resolve } from "node:path";
import type { Manifest } from "@michaelthielemann/kestrel";
import { BACKEND_PACKAGE_NAMES } from "@michaelthielemann/kestrel-upgrade/hosts";
import type { HostProblem } from "@michaelthielemann/kestrel-upgrade/plugin";

function packageNameOf(use: string): string {
  const parts = use.split("/");
  return use.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? use);
}

function versionAt(packageJson: string | undefined): string | null {
  if (packageJson === undefined) return null;
  try {
    const pkg: unknown = JSON.parse(readFileSync(packageJson, "utf8"));
    const version = typeof pkg === "object" && pkg !== null && "version" in pkg ? pkg.version : undefined;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

function versionBelowHost(root: string, hostPackage: string, name: string): string | null {
  try {
    const host = findPackageJSON(hostPackage, resolve(root, "package.json"));
    return host === undefined ? null : versionAt(findPackageJSON(name, host));
  } catch {
    return null;
  }
}

/**
 * One `mixed-versions` warning for every module of a backend package whose installed version differs
 * from the core's. With a host package the version is the one installed below it, since the host
 * brings its backend modules in transitively and loads that copy; the manifest's version is the
 * fallback. A module without any version, and every module outside `BACKEND_PACKAGE_NAMES`, does not count.
 */
export function mixedVersionProblems(input: {
  root: string;
  hostPackage?: string;
  manifest?: Manifest;
}): HostProblem[] {
  const { manifest } = input;
  if (manifest === undefined) return [];
  const problems: HostProblem[] = [];
  const seen = new Set<string>();
  for (const mod of manifest.modules) {
    const name = packageNameOf(mod.use);
    if (!BACKEND_PACKAGE_NAMES.includes(name) || seen.has(name)) continue;
    const version =
      (input.hostPackage === undefined ? null : versionBelowHost(input.root, input.hostPackage, name)) ?? mod.version;
    if (version === null || version === manifest.core.version) continue;
    seen.add(name);
    problems.push({
      code: "mixed-versions",
      severity: "warning",
      owner: "kestrel",
      module: name,
      reason: `${name} ${version} is installed next to @michaelthielemann/kestrel ${manifest.core.version}; the packages are released together, so update them to the same version`,
    });
  }
  return problems;
}
