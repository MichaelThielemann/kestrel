import type { Manifest, PipelineManifest } from "@michaelthielemann/kestrel";
import { stepTargetOf } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";
import type { FieldTree } from "./fields.ts";
import { matches, requiredPermissions } from "./permissions.ts";

/** Per resource the permissions of every booted pipeline that cuts or keeps fields of it: a caller holding all of one entry's reaches such a pipeline. */
export type FieldReach = ReadonlyMap<string, ReadonlyArray<readonly string[]>>;

const NAMES_RESOURCE: ReadonlySet<string> = new Set(["authz.fields", "authz.keepFields"]);

/** The {@link FieldReach} of the booted pipelines. */
export function fieldReach({ pipelines }: Pick<Manifest, "pipelines">): FieldReach {
  const reach = new Map<string, Array<readonly string[]>>();
  const resourcesIn = ({ steps }: PipelineManifest): Set<string> =>
    new Set(steps.flatMap((step) => (NAMES_RESOURCE.has(step.name) ? [stepTargetOf(step.spec) ?? ""] : [])));
  for (const pipeline of pipelines)
    for (const resource of resourcesIn(pipeline))
      reach.set(resource, [...(reach.get(resource) ?? []), requiredPermissions(pipeline)]);
  return reach;
}

/** Whether `granted` holds every permission of `wanted` as it is written there, so that a wildcard needs the same or a wider one. */
export function coversPermissions(granted: readonly string[], wanted: readonly string[]): boolean {
  return wanted.every((permission) => granted.some((own) => matches(own, permission)));
}

function coversTree(own: FieldTree, wanted: FieldTree): boolean {
  return [...wanted].every(([name, grant]) => {
    const held = own.get(name);
    if (held === undefined || held === true) return held === true;
    return grant !== true && coversTree(held, grant);
  });
}

/** Whether a caller who keeps `own` of an answer sees everything one who keeps `wanted` sees; `undefined` keeps nothing. */
export function coversFields(own: "all" | FieldTree | undefined, wanted: "all" | FieldTree | undefined): boolean {
  if (own === "all" || wanted === undefined) return true;
  return own !== undefined && wanted !== "all" && coversTree(own, wanted);
}
