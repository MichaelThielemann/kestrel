import type { PipelineManifest } from "@michaelthielemann/kestrel";
import { expectedShape } from "./fields.ts";
import type { Config } from "./impl.ts";
import { answeringStep, answersEntry, answersSomeone, contentModulesOf, cutResourceOf, identifies, judge, KEEP, keptBefore, reaching, resourcesOf, typeOf, writtenTypes, type GateFindings, type GateManifest, type Lack, type ManifestStep } from "./restricted.ts";

const ITEM_ANSWERS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(["media.get", "media.list", "media.listTrash", "media.update", "media.upload", "media.uploadWithId", "media.replace", "images.setFraming"].map((name) => [name, "media"])),
  ...Object.fromEntries(["authn.getUser", "authn.listUsers", "authn.createUser", "authn.updateUser"].map((name) => [name, "users"])),
};
const SHOWS_ENTRY: ReadonlySet<string> = new Set(["content.listTrash", "revisions.read", "revisions.readCopy"]);
const SHOWS_FIELDS: Readonly<Record<string, string>> = {
  "revisions.label": "the state an entry had",
  "revisions.list": "the state an entry had",
  "site.previewPath": "the address of an entry, its state and the title of another one",
  "site.readTree": "the title, the address and the state of every entry",
  "workflow.history": "the states an entry had",
  "workflow.status": "the state of an entry and the names of its empty required fields",
};
const SHOWS_EVERY_TYPE: Readonly<Record<string, string>> = {
  "events.listDead": "repeats the messages of failed runs, which can quote what a field holds",
  "insights.readStats": "repeats the messages of failed runs, which can quote what a field holds",
  "links.report": "names the fields of entries of every type and the addresses in them",
  "references.referrers": "names the fields of entries of every type that refer to one",
  "references.referrersMany": "names the fields of entries of every type that refer to one",
  "references.report": "names the fields of entries of every type and what they refer to",
};

interface Shown {
  type: string;
  resources: string[];
  lack(resource: string): Lack | undefined;
  certain: boolean;
}

function uncut(pipeline: PipelineManifest, answered: string): Shown["lack"] {
  const cut = cutResourceOf(pipeline);
  return (resource) => {
    if (cut === resource) return undefined;
    const step = `authz.fields:${resource}?shape=${expectedShape(pipeline.steps)}`;
    return { guard: cut, what: `answers ${answered} without ${step}, so such a caller receives every field of it`, fix: `end it with ${step}` };
  };
}

function unkept(pipeline: PipelineManifest, step: ManifestStep, shows: string): Shown["lack"] {
  const kept = keptBefore(pipeline, step);
  return (resource) => (kept.includes(resource) ? undefined : { guard: kept[0], what: `does not run ${KEEP}:${resource} before ${step.spec}, which shows such a caller ${shows}`, fix: `run ${KEEP}:${resource} before ${step.spec}` });
}

const itemResources = (manifest: Pick<GateManifest, "pipelines">, kind: string): string[] => [...new Set(manifest.pipelines.flatMap((pipeline) => (pipeline.steps.some(({ name }) => ITEM_ANSWERS[name] === kind) ? [cutResourceOf(pipeline) ?? []].flat() : [])))];

function shownBy(manifest: GateManifest, pipeline: PipelineManifest, step: ManifestStep, contentModules: ReadonlySet<string>): Shown | undefined {
  const kind = ITEM_ANSWERS[step.name];
  if (kind !== undefined) return { type: kind, resources: itemResources(manifest, kind), lack: uncut(pipeline, "the item"), certain: true };
  const type = typeOf(step);
  if (type === undefined) return undefined;
  const of = { type, resources: resourcesOf(manifest, contentModules, type) };
  if (answersEntry(step, contentModules)) return { ...of, lack: uncut(pipeline, "the entry"), certain: true };
  if (SHOWS_ENTRY.has(step.name)) return { ...of, lack: unkept(pipeline, step, "every field of an entry"), certain: true };
  const shows = SHOWS_FIELDS[step.name];
  return shows === undefined ? undefined : { ...of, lack: unkept(pipeline, step, `${shows}, also from a field it does not see`), certain: false };
}

function everyTypeWarnings(config: Config, manifest: GateManifest, pipeline: PipelineManifest, step: ManifestStep, contentModules: ReadonlySet<string>): GateFindings["warnings"] {
  const shows = SHOWS_EVERY_TYPE[step.name];
  if (shows === undefined) return [];
  const types = new Set(manifest.pipelines.flatMap(({ steps }) => steps.flatMap((other) => (contentModules.has(other.module) ? [typeOf(other) ?? ""] : []))));
  const grants = [...types].flatMap((type) => resourcesOf(manifest, contentModules, type).flatMap((resource) => (reaching(config, pipeline, type, resource)?.roles ?? []).map((role) => `fields.${role}.${resource}`)));
  if (grants.length === 0) return [];
  const named = [...new Set(grants)];
  return [
    {
      check: "restricted-read",
      pipeline: pipeline.name,
      message: `authz/roles: pipeline "${pipeline.name}" runs ${step.spec}, which ${shows}, also those ${named.join(" and ")} ${named.length === 1 ? "keeps" : "keep"} from a caller`,
      hint: "give the permission of the pipeline only to roles without a field grant for a content type",
    },
  ];
}

/**
 * Every pipeline that answers an entry, a media item or an account of which some role sees only a part, without the
 * step that makes the field grant hold for the answer: `authz.fields` at the end of one that answers it whole, and
 * `authz.keepFields` in front of a step that shows it in a form of its own, such as an earlier version. `problems` and
 * `warnings` are parted as in `restrictedWrites`; a step that shows single fields the grant may name is a warning, and
 * so is one that shows fields of entries of every type, which no step cuts. A pipeline that writes the type is left to
 * `restrictedWrites`, and one that answers nobody, or never learns who the caller is, needs neither step.
 */
export function restrictedReads(config: Config, manifest: GateManifest): GateFindings {
  const contentModules = contentModulesOf(manifest);
  const found: GateFindings = { problems: [], warnings: [] };
  for (const pipeline of manifest.pipelines.filter(identifies).filter(answersSomeone(manifest))) {
    const step = answeringStep(pipeline, contentModules);
    if (step === undefined) continue;
    found.warnings.push(...everyTypeWarnings(config, manifest, pipeline, step, contentModules));
    const shown = shownBy(manifest, pipeline, step, contentModules);
    if (shown === undefined || writtenTypes(pipeline, contentModules).has(shown.type)) continue;
    for (const resource of shown.resources) {
      const lack = shown.lack(resource);
      if (lack === undefined) continue;
      const { problems, warnings } = judge(config, pipeline, shown.type, resource, lack, "restricted-read", shown.certain);
      found.problems.push(...problems);
      found.warnings.push(...warnings);
    }
  }
  return found;
}
