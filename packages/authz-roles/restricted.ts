import type { Manifest, PipelineManifest } from "@michaelthielemann/kestrel";
import { contentChangeOf } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { stepTargetOf } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";
import { parseFieldsArgument } from "./fields.ts";
import type { Config, GateWarning } from "./impl.ts";
import { anonymousCan, matches, requiredPermissions } from "./permissions.ts";

export type ManifestStep = PipelineManifest["steps"][number];
export type GateManifest = Pick<Manifest, "pipelines" | "triggers" | "modules">;

/** What a check of the booted pipelines found: `problems` fail the boot, `warnings` are reported. */
export interface GateFindings {
  problems: string[];
  warnings: GateWarning[];
}

export const KEEP = "authz.keepFields";
const CUT = "authz.fields";
const WRITES_BESIDE_CONTENT: ReadonlySet<string> = new Set([
  "persistence.createOne",
  "persistence.updateOne",
  "revisions.saveCopy",
  "revisions.applyCopy",
  "revisions.dropCopy",
  "workflow.apply",
  "workflow.schedule",
  "workflow.unschedule",
]);
const ANSWERS_ENTRY: ReadonlySet<string> = new Set([
  "content.get",
  "content.list",
  "persistence.createOne",
  "persistence.updateOne",
  "persistence.findOne",
  "persistence.findMany",
  "revisions.listCopies",
  "site.resolve",
  "workflow.apply",
]);

export const own = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;

const kindsOf = (kind: string, names: readonly string[]): Array<[string, string]> => names.map((name) => [name, kind]);
const ITEM_ANSWERS: Readonly<Record<string, string>> = Object.fromEntries([
  ...kindsOf("media", [
    "media.get",
    "media.list",
    "media.listTrash",
    "media.update",
    "media.upload",
    "media.uploadWithId",
    "media.replace",
    "images.setFraming",
  ]),
  ...kindsOf("users", [
    "authn.getUser",
    "authn.listUsers",
    "authn.createUser",
    "authn.createUserWithRoles",
    "authn.updateUser",
  ]),
]);

/** What `step` answers whole when that is no entry of a content type: `media` or `users`. */
export const itemKindOf = (step: ManifestStep): string | undefined => own(ITEM_ANSWERS, step.name);

/** Every word the pipelines that answer items of `kind` give to `authz.fields`. */
export function resourcesOfItems(manifest: Pick<Manifest, "pipelines">, kind: string): string[] {
  return [
    ...new Set(
      manifest.pipelines.flatMap((pipeline) =>
        pipeline.steps.some((step) => itemKindOf(step) === kind) ? [cutResourceOf(pipeline) ?? []].flat() : [],
      ),
    ),
  ];
}

/** The type or collection a step's argument names, without a field behind it. */
export const typeOf = (step: ManifestStep): string | undefined => stepTargetOf(step.spec)?.split(".")[0];

/** The resource `authz.fields` cuts the answer of the pipeline as, `undefined` without the step. */
export const cutResourceOf = ({ steps }: PipelineManifest): string | undefined => {
  const cut = steps.find((step) => step.name === CUT);
  return cut === undefined ? undefined : parseFieldsArgument(cut.spec.slice(CUT.length + 1))?.resource;
};

export const contentModulesOf = (manifest: Pick<Manifest, "modules">): ReadonlySet<string> =>
  new Set(manifest.modules.filter((module) => module.provides.includes("content@1")).map((module) => module.name));

export const identifies = ({ steps }: PipelineManifest): boolean =>
  steps.some((step) => step.description.writes.some((path) => path === "identity" || path === "identity?"));

/** The resources whose fields the pipeline keeps before it runs `step`. */
export const keptBefore = ({ steps }: PipelineManifest, step: ManifestStep): string[] =>
  steps
    .slice(0, steps.indexOf(step))
    .flatMap((before) => (before.name === KEEP ? [stepTargetOf(before.spec) ?? ""] : []));

/** Whether a run of a pipeline can answer someone; one that only events or a schedule start cannot. */
export function answersSomeone(manifest: Pick<Manifest, "triggers">): (pipeline: PipelineManifest) => boolean {
  const routed = new Set(manifest.triggers.http.map((route) => route.pipeline));
  const startedAlone = new Set(
    [...manifest.triggers.events, ...manifest.triggers.crons].map((trigger) => trigger.pipeline),
  );
  return ({ name }) => routed.has(name) || !startedAlone.has(name);
}

/** Whether `step` answers whole entries of the type its argument names. */
export function answersEntry(step: ManifestStep, contentModules: ReadonlySet<string>): boolean {
  const change = contentChangeOf(step, contentModules);
  return change === "write" || change === "removeTranslation" || ANSWERS_ENTRY.has(step.name);
}

/** The types of which the pipeline writes entries. */
export function writtenTypes({ steps }: PipelineManifest, contentModules: ReadonlySet<string>): ReadonlySet<string> {
  return new Set(
    steps.flatMap((step) => {
      const type = typeOf(step);
      const change = contentChangeOf(step, contentModules);
      return type !== undefined &&
        (change === "write" || change === "removeTranslation" || WRITES_BESIDE_CONTENT.has(step.name))
        ? [type]
        : [];
    }),
  );
}

/**
 * The step whose answer the pipeline gives: the last one with an answer of its own. A step that adds to the answer in
 * front of it, or that reads it and declares no output, hands that answer on, unless it answers a whole entry itself.
 */
export function answeringStep(
  { steps }: PipelineManifest,
  contentModules: ReadonlySet<string>,
): ManifestStep | undefined {
  return [...steps].reverse().find((step) => {
    const { writes, reads, output, extendsOutput } = step.description;
    if (answersEntry(step, contentModules)) return true;
    return (
      writes.includes("result") &&
      extendsOutput === undefined &&
      (output !== undefined || !reads.some((path) => path === "result" || path === "result?"))
    );
  });
}

/** `type` and every other word the pipelines that handle entries of it give to `authz.fields`. */
export function resourcesOf(
  manifest: Pick<Manifest, "pipelines">,
  contentModules: ReadonlySet<string>,
  type: string,
): string[] {
  const cutAs = manifest.pipelines.flatMap((pipeline) => {
    const resource = cutResourceOf(pipeline);
    return resource !== undefined &&
      pipeline.steps.some((step) => contentModules.has(step.module) && typeOf(step) === type)
      ? [resource]
      : [];
  });
  return [...new Set([type, ...cutAs])];
}

function mayRun(config: Config, pipeline: PipelineManifest, roles: readonly string[]): boolean {
  return requiredPermissions(pipeline).every(
    (permission) =>
      anonymousCan(config, permission) ||
      roles.some((role) => (config.roles[role] ?? []).some((granted) => matches(granted, permission))),
  );
}

/** The roles with a field grant for `resource` that reach the pipeline: each on its own, or only several together. A role with a grant for `type` itself counts under that name alone. */
export function reaching(
  config: Config,
  pipeline: PipelineManifest,
  type: string,
  resource: string,
  guard?: string,
): { roles: string[]; alone: boolean } | undefined {
  const restricted = Object.entries(config.fields ?? {}).flatMap(([role, grants]) => {
    if (
      !Object.hasOwn(config.roles, role) ||
      !Object.hasOwn(grants, resource) ||
      (resource !== type && Object.hasOwn(grants, type))
    )
      return [];
    return guard !== undefined && Object.hasOwn(grants, guard) ? [] : [role];
  });
  if (restricted.length === 0 || !mayRun(config, pipeline, restricted)) return undefined;
  const able = restricted.filter((role) => mayRun(config, pipeline, [role]));
  return able.length > 0 ? { roles: able, alone: true } : { roles: restricted, alone: false };
}

/** The field grants of `roles` for `resource`, as a sentence says that they keep fields of `type` back. */
export function grantsOf(roles: readonly string[], resource: string, type: string): string {
  return `${roles.map((role) => `fields.${role}.${resource}`).join(" and ")} ${roles.length === 1 ? "keeps" : "keep"} fields of "${type}" from a caller`;
}

/** A step a pipeline lacks. `guard` is the resource such a step names instead, which keeps nothing from a role without a grant for it. */
export interface Lack {
  guard: string | undefined;
  what: string;
  fix: string;
}

/**
 * What a lack of `pipeline` means for the roles with a field grant for `resource`: a problem when one of them is sure to
 * reach it, the grant names the type itself, and the lack is `certain` to show or change a field the grant leaves out;
 * otherwise a warning.
 */
export function judge(
  config: Config,
  pipeline: PipelineManifest,
  type: string,
  resource: string,
  { guard, what, fix }: Lack,
  check: GateWarning["check"],
  certain = true,
): GateFindings {
  const reached = reaching(config, pipeline, type, resource, guard);
  if (reached === undefined) return { problems: [], warnings: [] };
  const { roles, alone } = reached;
  const head = `authz/roles: pipeline "${pipeline.name}" ${what}: ${grantsOf(roles, resource, type)}`;
  const hint =
    guard === undefined
      ? fix
      : `${fix}, or name what may be seen in ${roles.map((role) => `fields.${role}.${guard}`).join(" and ")}`;
  if (alone && resource === type && certain) return { problems: [`${head} – ${hint}`], warnings: [] };
  const doubt = !alone
    ? " that holds these roles together"
    : resource === type
      ? ""
      : `, if the grants for "${resource}" are meant for it`;
  return { problems: [], warnings: [{ check, pipeline: pipeline.name, message: `${head}${doubt}`, hint }] };
}
