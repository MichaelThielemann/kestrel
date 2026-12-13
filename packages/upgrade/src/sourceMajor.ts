import { existsSync } from "node:fs";
import { join } from "node:path";
import { previousCliCommand, SOURCE_MAJOR } from "./ruleHelpers.ts";
import { isFromVersion } from "./ruleSince.ts";
import { declaredMajor, installedVersions, majorOf } from "./versions.ts";

const CORE_PACKAGE = "@michaelthielemann/kestrel";

function projectMajors(root: string, from: string | undefined): number[] {
  const majors = from !== undefined && isFromVersion(from) ? [majorOf(from)] : [];
  if (!existsSync(join(root, "package.json"))) return majors;
  const installed = installedVersions(root).installed[CORE_PACKAGE];
  const major = installed === undefined ? declaredMajor(root, CORE_PACKAGE) : majorOf(installed);
  return major === undefined ? majors : [...majors, major];
}

/**
 * The message that refuses a project below {@link SOURCE_MAJOR}, naming {@link previousCliCommand}; `undefined` when
 * neither `from`, the installed `@michaelthielemann/kestrel` nor, when it is not installed, the range `package.json`
 * declares for it is below that major.
 */
export function olderProjectRefusal(root: string, from: string | undefined): string | undefined {
  const below = projectMajors(root, from).filter((major) => major < SOURCE_MAJOR);
  if (below.length === 0) return undefined;
  return `this project is on kestrel ${Math.min(...below)}.x, and this upgrade starts from ${SOURCE_MAJOR}.x; run "${previousCliCommand()}" first, then this command again`;
}
