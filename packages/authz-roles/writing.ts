import type { PipelineManifest } from "@michaelthielemann/kestrel";
import { contentChangeOf } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { stepTargetOf } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";
import { expectedShape } from "./fields.ts";
import type { Config, GateWarning } from "./impl.ts";
import { answeringStep, answersEntry, answersSomeone, contentModulesOf, cutResourceOf, grantsOf, identifies, judge, KEEP, own, reaching, resourcesOf, typeOf, type GateFindings, type GateManifest, type Lack } from "./restricted.ts";

const ENTRY_WRITES_BESIDE_CONTENT: ReadonlySet<string> = new Set(["persistence.createOne", "persistence.updateOne", "revisions.saveCopy", "revisions.applyCopy", "revisions.dropCopy", "workflow.apply", "workflow.schedule", "workflow.unschedule"]);
const NAMES_NO_FIELD: ReadonlySet<string> = new Set(["references.remap"]);

const REPORTS = [
  { of: "revisions.restore", step: "revisions.reportRestore", member: "restore", says: "a restore leaves the fields a caller does not see as they are" },
  { of: "revisions.applyCopy", step: "revisions.reportCopy", member: "_appliedCopy", says: "a working copy is applied with the fields a caller does not see" },
] as const;

function lacksOf(pipeline: PipelineManifest, type: string, resource: string, answers: boolean): Lack[] {
  const { steps } = pipeline;
  const lacks: Lack[] = [];
  const first = steps.findIndex((step) => typeOf(step) === type && !step.name.startsWith("authz.") && !NAMES_NO_FIELD.has(step.name));
  const spec = steps[first]?.spec;
  const kept = steps.slice(0, Math.max(first, 0)).flatMap((step) => (step.name === KEEP ? [stepTargetOf(step.spec) ?? ""] : []));
  if (spec !== undefined && !kept.includes(resource)) {
    lacks.push({ guard: kept[0], what: `does not run ${KEEP}:${resource} before ${spec}, so such a caller can change a field it does not see, or a refusal can name one`, fix: `run ${KEEP}:${resource} before ${spec}` });
  }
  const cut = cutResourceOf(pipeline);
  if (answers && cut !== resource) {
    const step = `authz.fields:${resource}?shape=${expectedShape(steps)}`;
    lacks.push({ guard: cut, what: `answers the entry without ${step}, so such a caller receives every field of it`, fix: `end it with ${step}` });
  }
  return lacks;
}

function reportWarnings(config: Config, pipeline: PipelineManifest, type: string, resource: string): GateWarning[] {
  const reached = reaching(config, pipeline, type, resource);
  if (reached?.alone !== true) return [];
  return REPORTS.flatMap(({ of, step, member, says }): GateWarning[] => {
    if (!pipeline.steps.some((other) => other.name === of && typeOf(other) === type)) return [];
    const warning = (message: string, hint: string): GateWarning[] => [{ check: "restricted-write", pipeline: pipeline.name, message: `authz/roles: pipeline "${pipeline.name}" ${message}`, hint }];
    if (!pipeline.steps.some(({ name }) => name === step)) return warning(`does not say that ${says}: ${grantsOf(reached.roles, resource, type)}`, `run ${step} at its end, before authz.fields:${resource}`);
    if (cutResourceOf(pipeline) !== resource) return [];
    const untold = reached.roles.filter((role) => own(config.fields?.[role], resource)?.some((path) => path === member || path === `${member}.notice`) !== true);
    if (untold.length === 0) return [];
    const missing = untold.map((role) => `fields.${role}.${resource}`).join(" and ");
    return warning(`cuts "${member}" out of its answer, which says that ${says}: ${missing} ${untold.length === 1 ? "does" : "do"} not name it`, `add "${member}" to ${missing}`);
  });
}

/**
 * Every pipeline that writes entries of a type some role sees only in part, without the two steps that make the field
 * grant hold for a write: `authz.keepFields` in front of the first step that handles the type, and `authz.fields` at the
 * end where the pipeline answers the entry. `problems` holds those a role with a field grant for the type is sure to
 * reach, since it holds every permission the pipeline asks for. `warnings` holds the uncertain ones: only several such
 * roles together hold the permissions, the grants name the type by another word, the one the pipelines that read it
 * give to `authz.fields`, or the answer to a restore or to an applied working copy does not tell the caller what became
 * of the fields it does not see. A pipeline only events or a schedule start answers nobody and needs the first step
 * alone, and one that never learns who the caller is needs neither.
 */
export function restrictedWrites(config: Config, manifest: GateManifest): GateFindings {
  const contentModules = contentModulesOf(manifest);
  const answered = answersSomeone(manifest);
  const problems: string[] = [];
  const warnings: GateWarning[] = [];
  for (const pipeline of manifest.pipelines.filter(identifies)) {
    const answering = answered(pipeline) ? answeringStep(pipeline, contentModules) : undefined;
    const types = new Set<string>();
    for (const step of pipeline.steps) {
      const type = typeOf(step);
      const change = contentChangeOf(step, contentModules);
      if (type !== undefined && (change === "write" || change === "removeTranslation" || ENTRY_WRITES_BESIDE_CONTENT.has(step.name))) types.add(type);
    }
    for (const type of types) {
      const answers = answering !== undefined && typeOf(answering) === type && answersEntry(answering, contentModules);
      for (const resource of resourcesOf(manifest, contentModules, type)) {
        for (const lack of lacksOf(pipeline, type, resource, answers)) {
          const found = judge(config, pipeline, type, resource, lack, "restricted-write");
          problems.push(...found.problems);
          warnings.push(...found.warnings);
        }
        if (answers) warnings.push(...reportWarnings(config, pipeline, type, resource));
      }
    }
  }
  return { problems, warnings };
}
