import type { PipelineManifest } from "@michaelthielemann/kestrel";
import type { Config } from "./impl.ts";

export function matches(granted: string, permission: string): boolean {
  if (granted === "*" || granted === permission) return true;
  if (granted.endsWith(".*")) return permission.startsWith(granted.slice(0, -1));
  return false;
}

export function anonymousCan(config: Pick<Config, "anonymous">, permission: string): boolean {
  return config.anonymous.some((granted) => matches(granted, permission));
}

/** The permissions of one pipeline's `authz.require:<perm>` steps, deduplicated, in step order. Steps inside an atomic group count like any other. */
export function requiredPermissions(pipeline: PipelineManifest): string[] {
  const seen = new Set<string>();
  const permissions: string[] = [];
  for (const step of pipeline.steps) {
    if (step.name !== "authz.require") continue;
    const colon = step.spec.indexOf(":");
    if (colon === -1) continue;
    const permission = step.spec.slice(colon + 1);
    if (seen.has(permission)) continue;
    seen.add(permission);
    permissions.push(permission);
  }
  return permissions;
}
