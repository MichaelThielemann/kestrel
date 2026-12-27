import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { Introspection } from "@michaelthielemann/kestrel/defineModule";
import { logWarn, type Logger } from "@michaelthielemann/kestrel/logger";
import { isScalar, isStatable, requirement, stated } from "@michaelthielemann/kestrel-contracts/helpers/live-when";
import type { RoutesConfig } from "./routes.ts";

/** Matches the specs of the steps that write a document of a type, capturing the type; a pipeline running one on a routed type must keep the paths. */
export const WRITE = /^content\.(create|createWithId|update|remove|removeTranslation):([^?]+)/;
const RESOLVE = /^site\.resolve:/;
const RESOLVE_LINKS = /^site\.resolveLinks:/;
const RULE_ARGUMENTS = new Set(["home", "slugField", "fallback", "prefixPrimary"]);
const READ = /^site\.(resolve|resolveLinks|route|attachPaths|previewPath|readTree):/;

function argumentOf(spec: string): ReturnType<typeof parseStepArgument> {
  return parseStepArgument(spec.slice(spec.indexOf(":") + 1));
}

/** Boot errors for a routed type whose model cannot carry a path. */
export function checkRoutedModel(config: RoutesConfig, model: ContentModel, logger: Logger): void {
  const problems: string[] = [];
  const routes = config.routes;
  for (const [type, route] of Object.entries(routes)) {
    const definition = model.types[type];
    if (!definition) {
      problems.push(`routes.${type}: the content model has no type "${type}"`);
      continue;
    }
    if (definition.kind !== "multi")
      problems.push(`routes.${type}: "${type}" is a single type; only multi types have paths`);
    const raw = definition.fields[route.slugField];
    const field = raw === undefined ? undefined : contentFieldDefinition(raw);
    if (field?.type !== "slug")
      problems.push(`routes.${type}.slugField: "${type}.${route.slugField}" must be a slug field`);
    for (const name of Object.keys(route.liveWhen))
      if (!(name in definition.fields)) problems.push(`routes.${type}.liveWhen: "${type}" has no field "${name}"`);
    if (route.parentField !== null) {
      const rawParent = definition.fields[route.parentField];
      const parent = rawParent === undefined ? undefined : contentFieldDefinition(rawParent);
      if (type !== config.mountTarget)
        problems.push(
          `routes.${type}.parentField: only the mount target type (${config.mountTarget}) may have parents`,
        );
      if (parent?.type !== "ref" || parent.to !== type || parent.localized === true)
        problems.push(
          `routes.${type}.parentField: "${type}.${route.parentField}" must be a non-localized ref to ${type}`,
        );
    }
    if (route.mount && definition.kind !== "multi")
      problems.push(`routes.${type}.mount: only multi types can be mounted`);
    if (route.mount && type === config.mountTarget)
      problems.push(`routes.${type}.mount: the mount target type cannot be mounted`);
    const nested = route.parentField !== null || route.mount;
    if (field?.type === "slug" && field.unique === true && nested) {
      problems.push(
        `routes.${type}: "${type}.${route.slugField}" must not be unique; it would reject the same slug under two different parents without naming the occupant`,
      );
    } else if (field?.type === "slug" && field.unique === true) {
      logWarn(
        logger,
        `site/default: "${type}.${route.slugField}" is unique; remove unique, the public path is already unique and names the occupant`,
        { type },
      );
    }
  }
  const mountable = Object.entries(routes)
    .filter(([, r]) => r.mount)
    .map(([t]) => t);
  if (mountable.length > 0) {
    if (!routes[config.mountTarget]) problems.push(`mountTarget: "${config.mountTarget}" is not routed`);
    if (!config.mounts)
      problems.push(
        `routes.${mountable[0] ?? ""}.mount needs "mounts": the single type and field that store the assignment`,
      );
    else if (
      model.types[config.mounts.type]?.kind !== "single" ||
      !(config.mounts.field in (model.types[config.mounts.type]?.fields ?? {}))
    )
      problems.push(`mounts: "${config.mounts.type}.${config.mounts.field}" must be a field of a single type`);
  }
  if (problems.length > 0) throw new Error(`site/default: ${problems.join("; ")}`);
}

function agrees(expected: unknown, actual: string): boolean {
  return !isStatable(expected) || stated(expected, actual);
}

/** The type a step `site.indexPath:<type>[?origin=import]` keeps the paths of, `undefined` for another step. */
export function pathIndexOf(spec: string): string | undefined {
  return spec.startsWith("site.indexPath:") ? argumentOf(spec).target : undefined;
}

/**
 * Boot errors for a pipeline that writes a routed type without keeping its paths, reads one with rules that contradict its route,
 * or resolves one without the route's `liveWhen` filter. A resolve step after `authn.requireUser` serves a signed-in preview and may stay unfiltered.
 */
export function checkPathWiring(manifest: ReturnType<Introspection["describe"]>, config: RoutesConfig): void {
  const problems: string[] = [];
  const routes = config.routes;
  const mountsSet = config.mounts === null ? null : `content.set:${config.mounts.type}`;
  for (const pipeline of manifest.pipelines) {
    const steps = pipeline.steps;
    steps.forEach((step, i) => {
      const write = WRITE.exec(step.spec);
      const writtenType = write?.[2];
      if (writtenType !== undefined && routes[writtenType]) {
        const index = `site.indexPath:${writtenType}`;
        if (step.atomic === undefined) {
          problems.push(
            `pipeline "${pipeline.name}": ${step.spec} must run in an atomic group that ends with ${index}`,
          );
        } else {
          let end = i;
          while (steps[end + 1]?.atomic === step.atomic) end++;
          const last = steps[end];
          if (last === undefined || pathIndexOf(last.spec) !== writtenType)
            problems.push(
              `pipeline "${pipeline.name}": the atomic group with ${step.spec} must end with ${index} (it ends with ${last?.spec ?? "nothing"})`,
            );
          else if (steps[end + 1]?.spec !== "site.announcePaths")
            problems.push(
              `pipeline "${pipeline.name}": site.announcePaths must follow the atomic group that ends with ${index}`,
            );
        }
      }
      if (mountsSet !== null && (step.spec === mountsSet || step.spec.startsWith(`${mountsSet}?`))) {
        let end = i;
        while (step.atomic !== undefined && steps[end + 1]?.atomic === step.atomic) end++;
        if (step.atomic === undefined || steps[end]?.spec !== "site.indexMounts")
          problems.push(
            `pipeline "${pipeline.name}": ${step.spec} must run in an atomic group that ends with site.indexMounts`,
          );
        else if (steps[end + 1]?.spec !== "site.announcePaths")
          problems.push(
            `pipeline "${pipeline.name}": site.announcePaths must follow the atomic group that ends with site.indexMounts`,
          );
      }
      const read = READ.test(step.spec) ? argumentOf(step.spec) : undefined;
      const readType = read?.target;
      const route = readType === undefined ? undefined : routes[readType];
      if (read && route) {
        const slugField = read.raw.slugField;
        const home = read.raw.home;
        if (slugField !== undefined && slugField !== route.slugField)
          problems.push(
            `pipeline "${pipeline.name}": ${step.spec} names slugField "${slugField}", but routes.${readType}.slugField is "${route.slugField}"`,
          );
        if (home !== undefined && home !== route.home)
          problems.push(
            `pipeline "${pipeline.name}": ${step.spec} names home "${home}", but routes.${readType}.home is ${route.home === null ? "unset" : `"${route.home}"`}`,
          );
      }
      const preview = steps.slice(0, i).some((earlier) => earlier.spec === "authn.requireUser");
      const resolve = RESOLVE.test(step.spec) ? argumentOf(step.spec) : undefined;
      const resolveRoute = resolve === undefined ? undefined : routes[resolve.target];
      if (resolve && resolveRoute && !preview) {
        const missing = Object.entries(resolveRoute.liveWhen).flatMap(([field, expected]) => {
          const actual = Object.hasOwn(resolve.raw, field) ? resolve.raw[field] : undefined;
          return actual !== undefined && agrees(expected, actual) ? [] : [requirement(field, expected)];
        });
        if (missing.length > 0)
          problems.push(
            `pipeline "${pipeline.name}": ${step.spec} must carry ${missing.join("&")}, the route's liveWhen, or it serves documents the route does not publish`,
          );
      }
      if (RESOLVE_LINKS.test(step.spec) && !preview) {
        const filtered = Object.keys(argumentOf(step.spec).raw).some((key) => !RULE_ARGUMENTS.has(key));
        const example = Object.values(routes).flatMap((r) => Object.entries(r.liveWhen))[0];
        if (!filtered && example !== undefined)
          problems.push(
            `pipeline "${pipeline.name}": ${step.spec} must carry a filter such as ${isScalar(example[1]) ? requirement(example[0], example[1]) : `${example[0]}=<value>`}, or it links to documents the routes do not publish`,
          );
      }
    });
  }
  if (problems.length > 0) throw new Error(`site/default: ${problems.join("; ")}`);
}

const PATH_REFUSALS = "site.refusals";

/**
 * Every step writing the whole `result` and naming, as `?deletedBy=`, a delete pipeline that runs
 * `site.indexPath` for a type that can have children or mounts, with no `site.refusals` of that type and
 * pipeline after it; shaped for `kestrel.warn`.
 */
export function missingPathRefusals(
  manifest: ReturnType<Introspection["describe"]>,
  config: RoutesConfig,
): Array<{ check: string; pipeline: string; message: string; hint: string }> {
  const mountable = Object.values(config.routes).some((route) => route.mount);
  const blockable = (type: string): boolean => {
    const route = config.routes[type];
    return route !== undefined && (route.parentField !== null || (type === config.mountTarget && mountable));
  };
  const indexed = new Map(
    manifest.pipelines.map((pipeline) => [
      pipeline.name,
      pipeline.steps.flatMap((step) => (step.name === "site.indexPath" ? [argumentOf(step.spec).target] : [])),
    ]),
  );
  const deletedByOf = (spec: string): string | undefined =>
    spec.includes(":") ? argumentOf(spec).raw.deletedBy : undefined;
  return manifest.pipelines.flatMap((pipeline) =>
    pipeline.steps.flatMap((step, i) => {
      const deletedBy = step.description.writes.includes("result") ? deletedByOf(step.spec) : undefined;
      if (deletedBy === undefined) return [];
      const covered = pipeline.steps
        .slice(i + 1)
        .flatMap((later) =>
          later.name === PATH_REFUSALS && deletedByOf(later.spec) === deletedBy ? [argumentOf(later.spec).target] : [],
        );
      return (indexed.get(deletedBy) ?? [])
        .filter((type) => blockable(type) && !covered.includes(type))
        .map((type) => ({
          check: "referrers-without-path-refusals",
          pipeline: pipeline.name,
          message: `pipeline "${pipeline.name}" runs ${step.spec} without ${PATH_REFUSALS}:${type}?deletedBy=${deletedBy} after it; its refusals leave out the child pages and mounted collections that keep ${deletedBy} from removing a document`,
          hint: `add ${PATH_REFUSALS}:${type}?deletedBy=${deletedBy} after ${step.spec}`,
        }));
    }),
  );
}

/**
 * Every pipeline that restores entries of the trash of a type whose route needs translated fields, and leaves its
 * `content.complete` with `origin=trash` or the `address` of that step out; shaped for `kestrel.warn`. `site.indexPath`
 * refuses what such a pipeline would store live, so the entry stays in the trash until it expires. A model with one
 * locale has no translation that could be refused.
 */
export function restoresWithoutAddress(
  manifest: ReturnType<Introspection["describe"]>,
  config: RoutesConfig,
  model: ContentModel,
): Array<{ check: string; pipeline: string; message: string; hint: string }> {
  if ((model.locales ?? []).length < 2) return [];
  return manifest.pipelines.flatMap((pipeline) => {
    const runs = pipeline.steps.map((step) => ({ name: step.name, ...argumentOf(step.spec) }));
    const restored = runs.flatMap(({ name, target }) => (name === "content.dropTrash" ? [target] : []));
    return [...new Set(restored)].flatMap((type) => {
      const route = config.routes[type];
      const fields = Object.entries(model.types[type]?.fields ?? {}).map(([name, field]) => ({
        name,
        ...contentFieldDefinition(field),
      }));
      if (route === undefined || !route.requireTranslatedFields || !fields.some((field) => field.localized === true))
        return [];
      if (
        runs.some(
          ({ name, target, raw }) =>
            name === "content.complete" && target === type && raw.origin === "trash" && raw.address === route.slugField,
        )
      )
        return [];
      if (Object.keys(route.liveWhen).length === 0) return [];
      const state = Object.entries(route.liveWhen).find(([name]) =>
        fields.some((field) => field.name === name && field.type === "enum"),
      );
      return [
        {
          check: "restore-without-address",
          pipeline: pipeline.name,
          message: `pipeline "${pipeline.name}" restores entries of ${type} without judging what their public address needs; site.indexPath refuses an entry that would be live in a language without its translated fields, and what no restore brings back is deleted when its time in the trash is over`,
          hint:
            state === undefined
              ? `set requireTranslatedFields: false on routes.${type}, or let an enum field decide its liveWhen; only such a field has a state in which content.complete can bring the entry back offline`
              : `run content.complete:${type}?${requirement(state[0], state[1])}&initial=<the state a document starts in>&origin=trash&address=${route.slugField} before the write, in its atomic group, and give content.requireRestorable:${type} the same initial and address; the entry then comes back offline`,
        },
      ];
    });
  });
}
