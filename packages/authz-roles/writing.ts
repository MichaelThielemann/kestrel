import type { PipelineManifest } from "@michaelthielemann/kestrel";
import { stepTargetOf } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";
import { expectedShape } from "./fields.ts";
import type { Config, GateWarning } from "./impl.ts";
import {
  answeringStep,
  answersEntry,
  answersSomeone,
  contentModulesOf,
  cutResourceOf,
  grantsOf,
  identifies,
  judge,
  KEEP,
  keptBefore,
  own,
  reaching,
  resourcesOf,
  resourcesOfItems,
  typeOf,
  writtenTypes,
  type GateFindings,
  type GateManifest,
  type Lack,
  type ManifestStep,
} from "./restricted.ts";

const NAMES_NO_FIELD: ReadonlySet<string> = new Set(["references.remap"]);
const ITEM_WRITES: Readonly<Record<string, string>> = {
  "authn.createUser": "users",
  "authn.createUserWithRoles": "users",
  "authn.importUser": "users",
  "authn.updateImportedUser": "users",
  "authn.updateUser": "users",
  "images.importFraming": "media",
  "images.setFraming": "media",
  "media.importTexts": "media",
  "media.replace": "media",
  "media.update": "media",
  "media.upload": "media",
  "media.uploadWithId": "media",
};

const REPORTS = [
  {
    of: "revisions.restore",
    step: "revisions.reportRestore",
    member: "restore",
    says: "a restore leaves the fields a caller does not see as they are",
  },
  {
    of: "revisions.applyCopy",
    step: "revisions.reportCopy",
    member: "_appliedCopy",
    says: "a working copy is applied with the fields a caller does not see",
  },
] as const;

const VERSION = "updatedAt";
const FILE_TEXTS = ["alt", "title", "description"];

interface AskedVersion {
  type: string;
  resource: string;
  onlySeeingOneOf?: readonly string[];
}

function versionsOf(contentModules: ReadonlySet<string>, { steps }: PipelineManifest): AskedVersion[] {
  const kept = steps.flatMap((step) => (step.name === KEEP ? (stepTargetOf(step.spec) ?? []) : []));
  return steps.flatMap((step): AskedVersion[] => {
    const ofFile = step.name === "media.expectTexts";
    const type = ofFile ? "media" : typeOf(step);
    if (
      type === undefined ||
      (!ofFile &&
        !(contentModules.has(step.module) && step.description.requiredQuery?.includes("expectedUpdatedAt") === true))
    )
      return [];
    return (kept.length === 0 ? [type] : kept).map((resource) => ({
      type,
      resource,
      ...(ofFile ? { onlySeeingOneOf: FILE_TEXTS } : {}),
    }));
  });
}

function versionWarnings(config: Config, manifest: GateManifest, contentModules: ReadonlySet<string>): GateWarning[] {
  const writes = manifest.pipelines
    .filter(identifies)
    .flatMap((pipeline) => versionsOf(contentModules, pipeline).map((version) => ({ pipeline, ...version })));
  const found = new Map<string, { role: string; resource: string; pipelines: string[] }>();
  for (const { pipeline, type, resource, onlySeeingOneOf } of writes) {
    const reached = reaching(config, pipeline, type, resource);
    if (reached?.alone !== true) continue;
    for (const role of reached.roles) {
      const seen = [...(own(config.anonymousFields, resource) ?? []), ...(own(config.fields?.[role], resource) ?? [])];
      if (seen.includes(VERSION) || onlySeeingOneOf?.some((field) => seen.includes(field)) === false) continue;
      const key = JSON.stringify([role, resource]);
      const entry = found.get(key) ?? { role, resource, pipelines: [] };
      if (!entry.pipelines.includes(pipeline.name)) entry.pipelines.push(pipeline.name);
      found.set(key, entry);
    }
  }
  return [...found.values()].flatMap(({ role, resource, pipelines }): GateWarning[] => {
    const [pipeline] = pipelines;
    if (pipeline === undefined) return [];
    const grant = `fields.${role}.${resource}`;
    return [
      {
        check: "restricted-write",
        pipeline,
        message: `authz/roles: ${pipelines.length === 1 ? "pipeline" : "pipelines"} ${pipelines.map((name) => `"${name}"`).join(", ")} ${pipelines.length === 1 ? "refuses" : "refuse"} a change without expectedUpdatedAt, the ${VERSION} as read, which ${grant} does not name, so the role "${role}" cannot make it`,
        hint: `add "${VERSION}" to ${grant}`,
      },
    ];
  });
}

function unkept(pipeline: PipelineManifest, step: ManifestStep, resource: string, so: string): Lack[] {
  const kept = keptBefore(pipeline, step);
  return kept.includes(resource)
    ? []
    : [
        {
          guard: kept[0],
          what: `does not run ${KEEP}:${resource} before ${step.spec}, so such a caller ${so}`,
          fix: `run ${KEEP}:${resource} before ${step.spec}`,
        },
      ];
}

function lacksOf(pipeline: PipelineManifest, type: string, resource: string, answers: boolean): Lack[] {
  const { steps } = pipeline;
  const lacks: Lack[] = [];
  const first = steps.find(
    (step) => typeOf(step) === type && !step.name.startsWith("authz.") && !NAMES_NO_FIELD.has(step.name),
  );
  if (first !== undefined)
    lacks.push(...unkept(pipeline, first, resource, "can change a field it does not see, or a refusal can name one"));
  const cut = cutResourceOf(pipeline);
  if (answers && cut !== resource) {
    const step = `authz.fields:${resource}?shape=${expectedShape(steps)}`;
    lacks.push({
      guard: cut,
      what: `answers the entry without ${step}, so such a caller receives every field of it`,
      fix: `end it with ${step}`,
    });
  }
  return lacks;
}

function reportWarnings(config: Config, pipeline: PipelineManifest, type: string, resource: string): GateWarning[] {
  const reached = reaching(config, pipeline, type, resource);
  if (reached?.alone !== true) return [];
  return REPORTS.flatMap(({ of, step, member, says }): GateWarning[] => {
    if (!pipeline.steps.some((other) => other.name === of && typeOf(other) === type)) return [];
    const warning = (message: string, hint: string): GateWarning[] => [
      {
        check: "restricted-write",
        pipeline: pipeline.name,
        message: `authz/roles: pipeline "${pipeline.name}" ${message}`,
        hint,
      },
    ];
    if (!pipeline.steps.some(({ name }) => name === step))
      return warning(
        `does not say that ${says}: ${grantsOf(reached.roles, resource, type)}`,
        `run ${step} at its end, before authz.fields:${resource}`,
      );
    if (cutResourceOf(pipeline) !== resource) return [];
    const untold = reached.roles.filter(
      (role) =>
        own(config.fields?.[role], resource)?.some((path) => path === member || path === `${member}.notice`) !== true,
    );
    if (untold.length === 0) return [];
    const missing = untold.map((role) => `fields.${role}.${resource}`).join(" and ");
    return warning(
      `cuts "${member}" out of its answer, which says that ${says}: ${missing} ${untold.length === 1 ? "does" : "do"} not name it`,
      `add "${member}" to ${missing}`,
    );
  });
}

/**
 * Every pipeline that writes entries of a type some role sees only in part, without the two steps that make the field
 * grant hold for a write: `authz.keepFields` in front of the first step that handles the type, and `authz.fields` at the
 * end where the pipeline answers the entry. `problems` holds those a role with a field grant for the type is sure to
 * reach, since it holds every permission the pipeline asks for. `warnings` holds the uncertain ones: only several such
 * roles together hold the permissions, the grants name the type by another word, the one the pipelines that read it
 * give to `authz.fields`, or the answer to a restore or to an applied working copy does not tell the caller what became
 * of the fields it does not see. A role that may write and does not see the `updatedAt` its writes have to name is a
 * warning too, one for all its pipelines. A pipeline only events or a schedule start answers nobody and needs the first step
 * alone, and one that never learns who the caller is needs neither. A pipeline that changes a media item or an account
 * is judged the same way; that it answers the item cut is left to `restrictedReads`.
 */
export function restrictedWrites(config: Config, manifest: GateManifest): GateFindings {
  const contentModules = contentModulesOf(manifest);
  const answered = answersSomeone(manifest);
  const problems: string[] = [];
  const warnings: GateWarning[] = [];
  const judged = (pipeline: PipelineManifest, type: string, resource: string, lacks: readonly Lack[]): void => {
    for (const lack of lacks) {
      const found = judge(config, pipeline, type, resource, lack, "restricted-write");
      problems.push(...found.problems);
      warnings.push(...found.warnings);
    }
  };
  for (const pipeline of manifest.pipelines.filter(identifies)) {
    const item = pipeline.steps.find(({ name }) => Object.hasOwn(ITEM_WRITES, name));
    const kind = item === undefined ? undefined : ITEM_WRITES[item.name];
    if (item !== undefined && kind !== undefined)
      for (const resource of resourcesOfItems(manifest, kind))
        judged(pipeline, kind, resource, unkept(pipeline, item, resource, "can change a field it does not see"));
    const answering = answered(pipeline) ? answeringStep(pipeline, contentModules) : undefined;
    for (const type of writtenTypes(pipeline, contentModules)) {
      const answers = answering !== undefined && typeOf(answering) === type && answersEntry(answering, contentModules);
      for (const resource of resourcesOf(manifest, contentModules, type)) {
        judged(pipeline, type, resource, lacksOf(pipeline, type, resource, answers));
        if (answers) warnings.push(...reportWarnings(config, pipeline, type, resource));
      }
    }
  }
  return { problems, warnings: [...warnings, ...versionWarnings(config, manifest, contentModules)] };
}
