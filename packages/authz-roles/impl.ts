import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Authz, AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import type { Rights } from "@michaelthielemann/kestrel-contracts/rights";
import type { AttachContext, Detach, Manifest, PipelineManifest } from "@michaelthielemann/kestrel";
import { ok, type Result } from "@michaelthielemann/kestrel/result";
import { resolveOutputSchema } from "@michaelthielemann/kestrel/schema";
import { coversFields, coversPermissions, fieldReach, type FieldReach } from "./covers.ts";
import { anonymousCan, matches, requiredPermissions } from "./permissions.ts";
import { namedRoles } from "./roleNames.ts";
import { restrictedReads } from "./reading.ts";
import { keptBefore } from "./restricted.ts";
import { restrictedWrites } from "./writing.ts";
import {
  answerShape,
  declaredPath,
  expectedShape,
  fieldTree,
  isBareList,
  itemSchemas,
  parseFieldsArgument,
  shapeFits,
  uncoveredMember,
  type AnswerShape,
  type FieldTree,
} from "./fields.ts";
export { anonymousCan, matches, requiredPermissions } from "./permissions.ts";
export { AUTHZ_REASONS, type AuthzReason } from "./reasons.ts";

/** Field paths per resource: which members of an answer a caller keeps. */
export type FieldGrants = Record<string, string[]>;

export interface Config {
  roles: Record<string, string[]>;
  roleClaim: string;
  anonymous: string[];
  /** What a caller without an identity keeps of each resource's answers. */
  anonymousFields?: FieldGrants;
  /** Per role, what a caller holding it keeps of each resource's answers; a role without a grant for a resource keeps everything. */
  fields?: Record<string, FieldGrants>;
  /** Pipelines a signed-in account without a configured role may run although they need a signed-in caller; every other one must run `authz.requireRole`. */
  rolelessPipelines?: readonly string[];
  /** Pipelines an HTTP trigger runs that are meant to let a caller without an identity change state, such as a login; boot fails for every other such pipeline, see {@link publicWriteProblems}. */
  publicWrites?: readonly string[];
  /** Pipelines that need a signed-in caller and may run without an `authz.require` step: any account with a configured role may call them; every other such pipeline an HTTP trigger runs is reported. */
  permissionlessPipelines?: readonly string[];
  /** Pipelines in `publicWrites` that run without `ratelimit.check` up front on purpose, because something in front of the server limits them; see {@link publicWriteRateLimitProblems}. */
  unlimitedPublicWrites?: readonly string[];
}

/** The pipelines open to any signed-in account unless config says otherwise: reading one's own identity and signing out. */
export const DEFAULT_ROLELESS_PIPELINES: readonly string[] = ["me", "logout"];

const GATE_PREFIXES = ["authn.", "authz.", "ratelimit."];

/**
 * One problem per pipeline that needs a signed-in caller (a step other than an `authz.*` one declares
 * `security: "required"`) but does not run `authz.requireRole` after that step and before the first step outside
 * `authn.*`, `authz.*` and `ratelimit.*`, unless config names it in
 * `rolelessPipelines`. Such a pipeline would serve an account whose roles grant nothing.
 */
export function roleGateProblems(config: Config, manifest: Pick<Manifest, "pipelines">): string[] {
  const open = new Set(config.rolelessPipelines ?? DEFAULT_ROLELESS_PIPELINES);
  const problems: string[] = [];
  for (const pipeline of manifest.pipelines) {
    if (open.has(pipeline.name)) continue;
    const signIn = pipeline.steps.findIndex(
      (step) => step.description.security === "required" && !step.name.startsWith("authz."),
    );
    if (signIn === -1) continue;
    const after = pipeline.steps.slice(signIn + 1);
    const firstWork = after.findIndex((step) => !GATE_PREFIXES.some((prefix) => step.name.startsWith(prefix)));
    const gate = after.findIndex((step) => step.name === "authz.requireRole");
    if (gate !== -1 && (firstWork === -1 || gate < firstWork)) continue;
    problems.push(
      `authz/roles: pipeline "${pipeline.name}" needs a signed-in caller (${pipeline.steps[signIn]!.spec}) but does not run authz.requireRole after it and before its first step outside authn, authz and ratelimit – add the step there, so that an account without a configured role is refused, or name the pipeline in rolelessPipelines`,
    );
  }
  return problems;
}

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
}

function union(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())];
}

export type PipelineVerdict = "granted" | "denied" | "unknown";

export function rolesOf(identity: Identity, claim: string): string[] {
  const value = identity.claims[claim];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  return [];
}

/**
 * Throws on the first pipeline that runs a step declaring `anonymous: "required"` without letting an
 * anonymous caller through: an authn step other than `authz.require` requires a signed-in caller, the
 * pipeline has no `authz.require` step whose permission could be checked, or its `authz.require`
 * permissions are not all granted to `anonymous`.
 */
export function assertAnonymousAccess(config: Config, manifest: Pick<Manifest, "pipelines">): void {
  for (const pipeline of manifest.pipelines) {
    const flagged = pipeline.steps.find((step) => step.description.anonymous === "required");
    if (!flagged) continue;
    const authnGate = pipeline.steps.find(
      (step) => step.description.security === "required" && step.name !== "authz.require",
    );
    if (authnGate) {
      throw new Error(
        `authz/roles: pipeline "${pipeline.name}" runs ${flagged.name}, whose output is also published without an access check, but ${authnGate.name} requires a signed-in caller`,
      );
    }
    const required = requiredPermissions(pipeline);
    if (required.length === 0) {
      throw new Error(
        `authz/roles: pipeline "${pipeline.name}" runs ${flagged.name}, whose output is also published without an access check, but has no authz.require step – gate it with authz.require:<permission> so that boot can check anonymous callers hold that permission`,
      );
    }
    const missing = required.find((permission) => !anonymousCan(config, permission));
    if (missing !== undefined) {
      throw new Error(
        `authz/roles: pipeline "${pipeline.name}" runs ${flagged.name}, whose output is also published without an access check, but anonymous callers lack "${missing}" – grant it in "anonymous" or stop publishing that step's output`,
      );
    }
  }
}

/**
 * The field paths `identity` keeps of `resource`: without an identity the `anonymousFields` grant, `undefined`
 * when there is none; with one, `"all"` when one of its configured roles has no field grant for the resource,
 * otherwise the union of its roles' grants and the anonymous one. An identity without a configured role is an
 * anonymous caller here: it keeps the anonymous grant, and nothing where there is none.
 */
export function fieldSet(
  config: Config,
  identity: Identity | undefined,
  resource: string,
): "all" | readonly string[] | undefined {
  const anonymous = own(config.anonymousFields, resource);
  if (identity === undefined) return anonymous;
  const roles = [...new Set(rolesOf(identity, config.roleClaim))].filter((role) => Object.hasOwn(config.roles, role));
  if (roles.length === 0) return anonymous;
  const grants = roles.map((role) => own(own(config.fields, role), resource));
  if (grants.some((grant) => grant === undefined)) return "all";
  return union(...grants.map((grant) => grant ?? []), anonymous ?? []);
}

/** The restricted answers of `resource` per audience label: `anonymous` for the anonymous grant, `role:<name>` for each role with a field grant (joined with the anonymous grant). A role without one is left out: it receives the whole answer. */
export function answersOf(config: Config, resource: string): Record<string, string[]> {
  const anonymous = own(config.anonymousFields, resource);
  const answers: Array<[string, string[]]> = anonymous === undefined ? [] : [["anonymous", [...anonymous]]];
  for (const role of Object.keys(config.roles)) {
    const grant = own(own(config.fields, role), resource);
    if (grant !== undefined) answers.push([`role:${role}`, union(grant, anonymous ?? [])]);
  }
  return Object.fromEntries(answers);
}

function writesResult(step: PipelineManifest["steps"][number]): boolean {
  return step.description.writes.some((path) => path.replace(/\?$/, "").split(".")[0] === "result");
}

/**
 * The pipelines whose answer goes to a caller without an identity: an HTTP trigger runs them, no step other
 * than `authz.require` declares `security: "required"`, `anonymous` grants every `authz.require` permission,
 * some step writes `result`, and no step up to the first one that does writes `identity` unconditionally
 * (a login answers the caller it signs in).
 */
export function anonymousPipelines(
  config: Config,
  manifest: Pick<Manifest, "pipelines" | "triggers">,
): PipelineManifest[] {
  const routed = new Set(manifest.triggers.http.map((route) => route.pipeline));
  return manifest.pipelines.filter((pipeline) => {
    if (!routed.has(pipeline.name)) return false;
    if (pipeline.steps.some((step) => step.description.security === "required" && step.name !== "authz.require"))
      return false;
    if (!requiredPermissions(pipeline).every((permission) => anonymousCan(config, permission))) return false;
    const firstWrite = pipeline.steps.findIndex(writesResult);
    if (firstWrite === -1) return false;
    return !pipeline.steps.slice(0, firstWrite + 1).some((step) => step.description.writes.includes("identity"));
  });
}

interface FieldCut {
  pipeline: PipelineManifest;
  spec: string;
  resource: string;
  shape: AnswerShape;
  fold: ReturnType<typeof resolveOutputSchema>;
  terminals: Array<PipelineManifest["steps"][number]>;
}

const SHAPE_WORDS: Record<AnswerShape, string> = {
  item: "one item",
  list: "a list ({ items, total })",
  array: "an array",
  file: "a file",
};

function cutOf(pipeline: PipelineManifest, problems: string[]): FieldCut | undefined {
  const last = pipeline.steps.findIndex((step) => step.name === "authz.fields");
  if (last === -1) return undefined;
  const step = pipeline.steps[last]!;
  const writer = pipeline.steps
    .slice(last + 1)
    .find((after) => after.name === "authz.fields" || after.description.writes.length > 0);
  if (writer !== undefined) {
    problems.push(
      `authz/roles: pipeline "${pipeline.name}" runs ${writer.spec} after ${step.spec} – authz.fields must be the last step`,
    );
    return undefined;
  }
  const target = parseFieldsArgument(step.spec.slice("authz.fields:".length));
  if (target === undefined) return undefined;
  const before = pipeline.steps.slice(0, last);
  const fold = resolveOutputSchema(before.map((s) => s.description));
  const binary = before.some((s) => s.description.binary === true);
  if (!shapeFits(fold, binary, target.shape)) {
    const declared = answerShape(fold, binary);
    const hint =
      declared === undefined || declared === target.shape
        ? ""
        : ` – write authz.fields:${target.resource}?shape=${declared}`;
    problems.push(
      `authz/roles: pipeline "${pipeline.name}" ends with ${step.spec}, but its declared output is not ${SHAPE_WORDS[target.shape]}${hint}`,
    );
  }
  return {
    pipeline,
    spec: step.spec,
    resource: target.resource,
    shape: target.shape,
    fold,
    terminals: before.filter((s) => s.description.terminalOutput !== undefined),
  };
}

function grantPathProblem(cuts: readonly FieldCut[], path: string): string | undefined {
  let hint: string | undefined;
  for (const cut of cuts) {
    if (cut.shape === "file") {
      if (/^headers\.[^.[\]]+$/.test(path)) return undefined;
      hint ??= 'name each header as "headers.<name>"';
      continue;
    }
    const schemas = [...itemSchemas(cut.fold, cut.shape), ...cut.terminals.map((s) => s.description.terminalOutput!)];
    const found = declaredPath(schemas, path);
    if (found.declared) return undefined;
    hint ??= found.hint;
  }
  return hint ?? "";
}

function grantEntries(config: Config): Array<[string, FieldGrants]> {
  return [
    ["anonymousFields", config.anonymousFields ?? {}],
    ...Object.entries(config.fields ?? {}).map(([role, grant]): [string, FieldGrants] => [`fields.${role}`, grant]),
  ];
}

function listCutAsItemProblem(config: Config, cut: FieldCut): string | undefined {
  if (cut.shape !== "item" || cut.fold === undefined || answerShape(cut.fold, false) !== "list") return undefined;
  const head = `authz/roles: pipeline "${cut.pipeline.name}" ends with ${cut.spec}, but its declared output`;
  const hint = ` – write authz.fields:${cut.resource}?shape=list`;
  if (isBareList(cut.fold)) return `${head} is a list ({ items, total }) with no member of its own${hint}`;
  const objects = itemSchemas(cut.fold, "item");
  const elements = itemSchemas(cut.fold, "list");
  for (const [label, byResource] of grantEntries(config)) {
    for (const path of own(byResource, cut.resource) ?? []) {
      if (!declaredPath(objects, path).declared && declaredPath(elements, path).declared)
        return `${head} reads as a list ({ items, total }) and ${label}.${cut.resource} names "${path}", which only its items declare${hint}`;
    }
  }
  return undefined;
}

function grantLabel(config: Config, audience: string, resource: string): string {
  if (audience === "anonymous") return `anonymousFields.${resource} does not grant`;
  const role = `fields.${audience.slice("role:".length)}.${resource}`;
  return own(config.anonymousFields, resource) === undefined
    ? `${role} does not grant`
    : `${role} and anonymousFields.${resource} do not grant`;
}

const CUTS_ITS_EARLY_ANSWER: ReadonlySet<string> = new Set(["media.upload", "media.uploadWithId", "media.replace"]);

function terminalProblems(config: Config, cut: FieldCut): string[] {
  const problems: string[] = [];
  const audiences = Object.entries(answersOf(config, cut.resource));
  for (const step of cut.terminals) {
    const cutsItself = CUTS_ITS_EARLY_ANSWER.has(step.name);
    if (cutsItself && keptBefore(cut.pipeline, step).includes(cut.resource)) continue;
    const fix = cutsItself
      ? ` – run authz.keepFields:${cut.resource} before ${step.spec}, which then leaves it out itself`
      : "";
    const head = `authz/roles: pipeline "${cut.pipeline.name}" can end at ${step.spec} before authz.fields:${cut.resource}, and that answer`;
    for (const [audience, paths] of audiences) {
      const uncovered = uncoveredMember(step.description.terminalOutput!, fieldTree(paths));
      if (uncovered === undefined) continue;
      problems.push(
        uncovered.kind === "ungranted"
          ? `${head} carries "${uncovered.path}", which ${grantLabel(config, audience, cut.resource)}${fix}`
          : `${head} is an open object at ${uncovered.path === "" ? "the root" : uncovered.path}, which no grant can bound${fix}`,
      );
      if (uncovered.kind === "open") break;
    }
  }
  return [...new Set(problems)];
}

/**
 * Every way the booted pipelines and the field grants contradict each other, one message each: a step after
 * `authz.fields`, a shape parameter the declared output contradicts, an anonymously answered pipeline that does
 * not end with `authz.fields` or whose resource has no anonymous grant, an early answer (`terminalOutput`) the
 * anonymous grant does not cover, a grant naming a field no pipeline of its resource declares, and a grant for
 * a resource no pipeline cuts.
 */
export function fieldGrantProblems(config: Config, manifest: Pick<Manifest, "pipelines" | "triggers">): string[] {
  const problems: string[] = [];
  const cuts = new Map<string, FieldCut[]>();
  for (const pipeline of manifest.pipelines) {
    const cut = cutOf(pipeline, problems);
    if (cut === undefined) continue;
    cuts.set(cut.resource, [...(cuts.get(cut.resource) ?? []), cut]);
  }
  for (const pipeline of anonymousPipelines(config, manifest)) {
    const cut = [...cuts.values()].flat().find((c) => c.pipeline === pipeline);
    if (cut === undefined) {
      if (pipeline.steps.every((step) => step.name !== "authz.fields")) {
        problems.push(
          `authz/roles: pipeline "${pipeline.name}" answers anonymous callers but does not end with authz.fields:<resource>?shape=${expectedShape(pipeline.steps)} – end it with the step, so that its answer carries only the fields anonymous callers may see; authz.fields is no access gate: a pipeline that changes data needs authn.requireUser and authz.requireRole before that step, or an entry in publicWrites and a rate limit when it is meant to be reachable without signing in`,
        );
      }
      continue;
    }
    if (own(config.anonymousFields, cut.resource) === undefined) {
      problems.push(
        `authz/roles: pipeline "${pipeline.name}" answers anonymous callers and ends with authz.fields:${cut.resource}, but anonymousFields grants nothing for "${cut.resource}"`,
      );
    }
  }
  for (const cut of [...cuts.values()].flat()) {
    const listAsItem = listCutAsItemProblem(config, cut);
    if (listAsItem !== undefined) problems.push(listAsItem);
    problems.push(...terminalProblems(config, cut));
  }
  for (const [label, byResource] of grantEntries(config)) {
    for (const [resource, paths] of Object.entries(byResource)) {
      const resourceCuts = cuts.get(resource);
      if (resourceCuts === undefined) {
        problems.push(
          `authz/roles: ${label} grants fields of "${resource}", but no pipeline ends with authz.fields:${resource}`,
        );
        continue;
      }
      for (const path of paths) {
        const hint = grantPathProblem(resourceCuts, path);
        if (hint === undefined) continue;
        problems.push(
          `authz/roles: ${label}.${resource} names "${path}", which no pipeline ending with authz.fields:${resource} declares${hint === "" ? "" : ` – ${hint}`}`,
        );
      }
    }
  }
  return problems;
}

/** A condition `attach` reports as a boot warning; `check` names the check that found it. */
export interface GateWarning {
  check: "missing-permission" | "unknown-pipeline" | "restricted-write" | "restricted-read";
  pipeline: string;
  message: string;
  hint: string;
  /** Set where no step of a pipeline settles the finding. */
  note?: true;
}

function routesOf(manifest: Pick<Manifest, "triggers">, wanted: (method: string) => boolean): Map<string, string[]> {
  const routes = new Map<string, string[]>();
  for (const route of manifest.triggers.http) {
    if (wanted(route.method.toUpperCase()))
      routes.set(route.pipeline, [...(routes.get(route.pipeline) ?? []), `${route.method} ${route.path}`]);
  }
  return routes;
}

type ManifestStep = PipelineManifest["steps"][number];

function permissionOf(step: ManifestStep): string | undefined {
  const colon = step.spec.indexOf(":");
  return step.name === "authz.require" && colon !== -1 ? step.spec.slice(colon + 1) : undefined;
}

function refusesAnonymous(config: Config, step: ManifestStep): boolean {
  if (step.description.security === "required" && !step.name.startsWith("authz.")) return true;
  const permission = permissionOf(step);
  return permission !== undefined && !anonymousCan(config, permission);
}

/**
 * The first step of `pipeline` that changes state (`effect` `write`, or no `effect` at all) and that a caller
 * without an identity reaches: no step before it requires a signed-in caller (a step other than an `authz.*` one
 * declaring `security: "required"`) or runs `authz.require` with a permission `anonymous` lacks. `undefined` when
 * every such step sits behind a gate or the pipeline changes nothing. The leading `ratelimit.check` steps
 * ({@link leadingRateLimitChecks}) are skipped: their only write is the counter of the limit.
 */
export function anonymousWrite(config: Config, pipeline: PipelineManifest): ManifestStep | undefined {
  for (const step of pipeline.steps.slice(leadingRateLimitChecks(pipeline.steps))) {
    if (refusesAnonymous(config, step)) return undefined;
    if ((step.description.effect ?? "write") === "write") return step;
  }
  return undefined;
}

/**
 * `public-write`: one problem per pipeline an HTTP trigger runs, whatever its method, that lets a caller without an
 * identity reach a step that changes state ({@link anonymousWrite}), unless config names it in `publicWrites`.
 */
export function publicWriteProblems(config: Config, manifest: Pick<Manifest, "pipelines" | "triggers">): string[] {
  const listed = new Set(config.publicWrites ?? []);
  const routed = routesOf(manifest, () => true);
  const problems: string[] = [];
  for (const pipeline of manifest.pipelines) {
    const routes = routed.get(pipeline.name);
    if (routes === undefined || listed.has(pipeline.name)) continue;
    const step = anonymousWrite(config, pipeline);
    if (step === undefined) continue;
    const effect = step.description.effect === undefined ? "declares no effect, which counts as a write" : "writes";
    problems.push(
      `authz/roles: pipeline "${pipeline.name}" (${routes.join(", ")}) lets a caller without an identity reach ${step.spec}, which ${effect} – run authn.requireUser and authz.requireRole before that step, or name the pipeline in publicWrites when it is meant to be reachable without signing in`,
    );
  }
  return problems;
}

function leadingRun(steps: ReadonlyArray<{ name: string }>, belongs: (name: string) => boolean): number {
  const outside = steps.findIndex((step) => !belongs(step.name));
  return outside === -1 ? steps.length : outside;
}

/** How many steps at the start of `steps` are `ratelimit.check`; any other step, a `ratelimit.*` one included, ends the run. */
export function leadingRateLimitChecks(steps: ReadonlyArray<{ name: string }>): number {
  return leadingRun(steps, (name) => name === "ratelimit.check");
}

/** Whether `steps` run `ratelimit.check` before their first step outside `ratelimit.*`. */
export function rateLimitedUpFront(steps: ReadonlyArray<{ name: string }>): boolean {
  return steps
    .slice(
      0,
      leadingRun(steps, (name) => name.startsWith("ratelimit.")),
    )
    .some((step) => step.name === "ratelimit.check");
}

/**
 * `public-write-rate-limit`: when a module registers `ratelimit.check`, one problem per booted pipeline in
 * `publicWrites` that does not run it before its first step outside `ratelimit.*` ({@link rateLimitedUpFront}),
 * unless config names it in `unlimitedPublicWrites`. Without such a module nothing is reported.
 */
export function publicWriteRateLimitProblems(
  config: Config,
  manifest: Pick<Manifest, "pipelines" | "steps">,
): string[] {
  if (!manifest.steps.some((step) => step.name === "ratelimit.check")) return [];
  const listed = new Set(config.publicWrites ?? []);
  const unlimited = new Set(config.unlimitedPublicWrites ?? []);
  const problems: string[] = [];
  for (const pipeline of manifest.pipelines) {
    if (!listed.has(pipeline.name) || unlimited.has(pipeline.name) || rateLimitedUpFront(pipeline.steps)) continue;
    problems.push(
      `authz/roles: pipeline "${pipeline.name}" is in publicWrites but does not run ratelimit.check before its first step outside ratelimit, so a caller without an identity can repeat it without limit – put ratelimit.check:<bucket> first, or name the pipeline in unlimitedPublicWrites when something in front of the server limits it`,
    );
  }
  return problems;
}

/**
 * `unknown-pipeline`: one warning per entry of `publicWrites`, `rolelessPipelines`, `permissionlessPipelines` and
 * `unlimitedPublicWrites` that names no booted pipeline, such as a misspelt name, and per entry of
 * `unlimitedPublicWrites` that `publicWrites` does not name. The default entries `me` and `logout` are left out.
 */
export function unknownPipelineWarnings(config: Config, manifest: Pick<Manifest, "pipelines">): GateWarning[] {
  const booted = new Set(manifest.pipelines.map((pipeline) => pipeline.name));
  const lists: Array<[string, readonly string[], readonly string[]]> = [
    ["publicWrites", config.publicWrites ?? [], []],
    ["rolelessPipelines", config.rolelessPipelines ?? [], DEFAULT_ROLELESS_PIPELINES],
    ["permissionlessPipelines", config.permissionlessPipelines ?? [], DEFAULT_ROLELESS_PIPELINES],
    ["unlimitedPublicWrites", config.unlimitedPublicWrites ?? [], []],
  ];
  const warnings: GateWarning[] = [];
  for (const [list, names, defaults] of lists) {
    for (const name of new Set(names)) {
      if (booted.has(name) || defaults.includes(name)) continue;
      warnings.push({
        check: "unknown-pipeline",
        pipeline: name,
        message: `authz/roles: ${list} names "${name}", which is no booted pipeline, so the entry has no effect`,
        hint: `correct the name in ${list}, or remove the entry`,
      });
    }
  }
  const listed = new Set(config.publicWrites ?? []);
  for (const name of new Set(config.unlimitedPublicWrites ?? [])) {
    if (!booted.has(name) || listed.has(name)) continue;
    warnings.push({
      check: "unknown-pipeline",
      pipeline: name,
      message: `authz/roles: unlimitedPublicWrites names "${name}", which publicWrites does not name, so the entry has no effect`,
      hint: "remove the entry, or, when the pipeline is meant to write for callers without an identity, name it in publicWrites too",
    });
  }
  return warnings;
}

/**
 * `missing-permission`: one warning per pipeline an HTTP trigger runs that needs a signed-in caller (a step other
 * than an `authz.*` one declares `security: "required"`) but runs no `authz.require` step, unless config names it in
 * `permissionlessPipelines`. `authz.requireRole` only refuses an account without a configured role, so every account
 * with one may call such a pipeline.
 */
export function missingPermissionWarnings(
  config: Config,
  manifest: Pick<Manifest, "pipelines" | "triggers">,
): GateWarning[] {
  const exempt = new Set(config.permissionlessPipelines ?? DEFAULT_ROLELESS_PIPELINES);
  const routed = routesOf(manifest, () => true);
  const warnings: GateWarning[] = [];
  for (const pipeline of manifest.pipelines) {
    const routes = routed.get(pipeline.name);
    if (routes === undefined || exempt.has(pipeline.name)) continue;
    const signIn = pipeline.steps.find(
      (step) => step.description.security === "required" && !step.name.startsWith("authz."),
    );
    if (signIn === undefined || requiredPermissions(pipeline).length > 0) continue;
    warnings.push({
      check: "missing-permission",
      pipeline: pipeline.name,
      message: `authz/roles: pipeline "${pipeline.name}" on ${routes.join(", ")} needs a signed-in caller but runs no authz.require step, so every account with a configured role may call it`,
      hint: "add authz.require:<permission> for what it does, or name the pipeline in permissionlessPipelines when every signed-in account may run it",
    });
  }
  return warnings;
}

export interface AuthzRoles extends Authz, Rights {
  canAnonymous(permission: string): boolean;
  /** Whether the identity holds at least one role the config defines. */
  hasRole(identity: Identity): boolean;
  /** The field tree `identity` keeps of `resource`, `"all"`, or `undefined` for an anonymous caller without a grant; see {@link fieldSet}. */
  fieldsFor(identity: Identity | undefined, resource: string): "all" | FieldTree | undefined;
  /** See {@link answersOf}. */
  answersOf(resource: string): Record<string, string[]>;
  /** Checks the booted pipelines: reports the role names {@link namedRoles} finds, {@link missingPermissionWarnings}, {@link unknownPipelineWarnings} and the warnings of {@link restrictedWrites} and {@link restrictedReads} through `kestrel.warn` and throws on every other problem, {@link publicWriteProblems}, {@link publicWriteRateLimitProblems} and the problems of {@link restrictedWrites} and {@link restrictedReads} included, one per line. */
  attach(kestrel: AttachContext): Detach;
  /** Per booted pipeline: `granted` when the caller passes every `authz.require` step, `denied` when it fails one, `unknown` when the pipeline has none. Without an identity the `anonymous` grants decide, as in `authz.require`; a signed-in caller holds its roles' grants and the `anonymous` ones. */
  describePipelineAccess(identity: Identity | undefined): Record<string, PipelineVerdict>;
  /** The configured roles `identity` covers as {@link Rights.covers} says, so that it may give them to an account; in config order. */
  grantableRoles(identity: Identity | undefined): string[];
  /** The configured role names, corrected as {@link namedRoles} says, in config order. */
  listRoles(): string[];
  rolesWith(permissions: readonly string[]): string[];
}

/** `can` grants a permission to a signed-in caller whose roles grant it, and to every signed-in caller when `anonymous` grants it: what an anonymous caller may do, a signed-in one may do too. The role names of `given` count in the form {@link namedRoles} gives them. `covers` counts the fields of the answers the pipelines of `manifest` cut, or of those `attach` gives; before either is known, of every answer a grant names. */
export function createAuthzRoles(given: Config, manifest?: Pick<Manifest, "pipelines">): AuthzRoles {
  const { config, aliases, warnings } = namedRoles(given);
  const roles = new Map(Object.entries(config.roles));
  const trees = new Map<string, FieldTree>();
  let gates: ReadonlyMap<string, readonly string[]> | undefined;
  let reach: FieldReach | undefined = manifest === undefined ? undefined : fieldReach(manifest);

  const holderOf = (role: string): Identity => ({ id: "", claims: { [config.roleClaim]: [role] } });
  const named = (identity: Identity): Identity =>
    aliases.size === 0
      ? identity
      : {
          ...identity,
          claims: {
            ...identity.claims,
            [config.roleClaim]: rolesOf(identity, config.roleClaim).map((role) => aliases.get(role) ?? role),
          },
        };

  function holds(identity: Identity, permission: string): boolean {
    return (
      anonymousCan(config, permission) ||
      rolesOf(named(identity), config.roleClaim).some((role) =>
        (roles.get(role) ?? []).some((granted) => matches(granted, permission)),
      )
    );
  }

  const grantedTo = (identity: Identity | undefined): string[] => [
    ...config.anonymous,
    ...(identity === undefined
      ? []
      : rolesOf(named(identity), config.roleClaim).flatMap((role) => roles.get(role) ?? [])),
  ];

  function fieldsFor(identity: Identity | undefined, resource: string): "all" | FieldTree | undefined {
    const paths = fieldSet(config, identity === undefined ? undefined : named(identity), resource);
    if (paths === "all" || paths === undefined) return paths;
    const key = JSON.stringify([...paths].sort());
    let tree = trees.get(key);
    if (tree === undefined) {
      tree = fieldTree(paths);
      trees.set(key, tree);
    }
    return tree;
  }

  function narrowedResources(granted: readonly string[]): string[] {
    if (reach === undefined)
      return [
        ...new Set(
          [config.anonymousFields ?? {}, ...Object.values(config.fields ?? {})].flatMap((grants) =>
            Object.keys(grants),
          ),
        ),
      ];
    return [...reach].flatMap(([resource, ways]) =>
      ways.some((required) => coversPermissions(granted, required)) ? [resource] : [],
    );
  }

  function coversAll(identity: Identity | undefined, other: Identity): boolean {
    const undeclared = rolesOf(named(other), config.roleClaim).some((role) => !roles.has(role));
    const wanted = undeclared ? ["*", ...grantedTo(other)] : grantedTo(other);
    return (
      coversPermissions(grantedTo(identity), wanted) &&
      narrowedResources(wanted).every((resource) =>
        coversFields(fieldsFor(identity, resource), fieldsFor(other, resource)),
      )
    );
  }

  return {
    async can(identity, permission): Promise<Result<boolean, AuthzError>> {
      return ok(holds(identity, permission));
    },
    async covers(identity, other): Promise<Result<boolean, AuthzError>> {
      return ok(coversAll(identity, other));
    },
    grantableRoles(identity) {
      return [...roles.keys()].filter((role) => coversAll(identity, holderOf(role)));
    },
    canAnonymous(permission) {
      return anonymousCan(config, permission);
    },
    hasRole(identity) {
      return rolesOf(named(identity), config.roleClaim).some((role) => roles.has(role));
    },
    fieldsFor,
    answersOf(resource) {
      return answersOf(config, resource);
    },
    attach(kestrel) {
      const booted = kestrel.describe();
      const restricted = [restrictedWrites(config, booted), restrictedReads(config, booted)];
      for (const warning of [
        ...warnings,
        ...missingPermissionWarnings(config, booted),
        ...unknownPipelineWarnings(config, booted),
        ...restricted.flatMap((found) => found.warnings),
      ])
        kestrel.warn?.(warning);
      assertAnonymousAccess(config, booted);
      const problems = [
        ...publicWriteProblems(config, booted),
        ...publicWriteRateLimitProblems(config, booted),
        ...roleGateProblems(config, booted),
        ...fieldGrantProblems(config, booted),
        ...restricted.flatMap((found) => found.problems),
      ];
      if (problems.length > 0) throw new Error(problems.join("\n"));
      gates = new Map(booted.pipelines.map((p): [string, readonly string[]] => [p.name, requiredPermissions(p)]));
      reach = fieldReach(booted);
      return () => {
        gates = undefined;
        reach = manifest === undefined ? undefined : fieldReach(manifest);
      };
    },
    describePipelineAccess(identity): Record<string, PipelineVerdict> {
      if (!gates) throw new Error("authz/roles: not attached to a booted instance");
      return Object.fromEntries(
        [...gates].map(([name, required]): [string, PipelineVerdict] => {
          if (required.length === 0) return [name, "unknown"];
          const passes = identity
            ? required.every((permission) => holds(identity, permission))
            : required.every((permission) => anonymousCan(config, permission));
          return [name, passes ? "granted" : "denied"];
        }),
      );
    },
    listRoles(): string[] {
      return [...roles.keys()];
    },
    rolesWith: (permissions) =>
      [...roles.keys()].filter((role) => permissions.every((permission) => holds(holderOf(role), permission))),
  };
}
