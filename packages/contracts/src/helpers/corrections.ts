import type { PipelineManifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import type { TransferReportLine } from "../transferContext.ts";
import { isRecord } from "./guards.ts";
import { CORRECTION_CHANGES, type CorrectedValue, type CorrectionChange } from "./identifiers.ts";
import { stepTargetOf } from "./jobs.pipelines.ts";
import { REMOVED_LIMIT } from "./text-characters.ts";

export { CORRECTION_CHANGES, type CorrectionChange } from "./identifiers.ts";

/** The length up to which a value stands in {@link Correction.written} and in the report of an import, counted as `String.length` counts. */
export const WRITTEN_LIMIT = 1024;

/** How many corrections an answer, and the report of an import about one entry, name one by one; both give the number of all. */
export const CORRECTIONS_LIMIT = 50;

/** One value a write stored in another form than it was sent. It names no secret: a password is never corrected. */
export interface Correction {
  /** Where the value stands in the sent body, as a JSON Pointer such as `/rules/1/from`; inside a JSON field it goes on to the text itself, such as `/blocks/0/text`. The name of an uploaded file has `/files/<n>/filename`, with `n` its place among the sent files, from 0. */
  path: string;
  /** The stored value. Absent when it is longer than {@link WRITTEN_LIMIT}: a long text is not repeated, and the stored document holds it. */
  written?: string;
  /** What was changed, never empty. */
  changes: CorrectionChange[];
  /** The control characters that were removed, such as `U+0007`, each once and at most 16 of them; there when `changes` holds `control-characters`. */
  removed?: string[];
}

/** What a write has corrected, as its answer holds it in `_corrected`. */
export interface Corrections {
  /** The first {@link CORRECTIONS_LIMIT} in the order of the body. */
  corrections: readonly Correction[];
  /** How many there are, also those `corrections` leaves out. */
  total: number;
}

/** What the steps of a run have corrected so far. */
export interface NotedCorrections extends Corrections {
  /** How many of `total` have each change; a value with two of them counts for both. */
  changes: Readonly<Record<CorrectionChange, number>>;
  /** Every path corrected, also those `corrections` leaves out, with its changes. */
  paths: ReadonlyMap<string, readonly CorrectionChange[]>;
}

/** A line of an import's report about one corrected value, `corrected`: what {@link Correction} names, as data beside the value of the file. */
export interface CorrectedLine extends TransferReportLine, Pick<Correction, "path" | "changes" | "removed"> {}

/** The line that ends the corrections of an entry in an import's report, `corrected-more`: the numbers its `value` and `written` give as a sentence, as data. */
export interface CorrectedMoreLine extends TransferReportLine {
  /** How many values were corrected, also those named one by one. */
  total: number;
  /** How many of them have each change; a value with two of them counts for both, and a change none has is left out. */
  counts: Readonly<Partial<Record<CorrectionChange, number>>>;
}

/** A value a step has corrected, and the {@link pointerTo} its place in the sent body. */
export interface CorrectedAt extends CorrectedValue {
  path: string;
  /** For a value that stands beside the body, such as the name of an uploaded file: what was sent, and the field of a transfer file's entry that holds it. The report of an import names both. */
  sent?: { field: string; value: string };
}

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** What the steps of this run have corrected so far; {@link noteCorrections} adds to it, {@link withCorrections} answers it. */
      corrections?: NotedCorrections;
    }
  }
}

const MEMBER = "_corrected";
const NOTES = "corrections";

/** The `writes` entry of a step that calls {@link noteCorrections}; {@link unmergedCorrections} recognizes the step by it. */
export const NOTES_CORRECTIONS = `${NOTES}?`;

/** The JSON Schema of the member `_corrected` alone: the `extendsOutput` of a step that adds it to the answer of an earlier one. */
export const CORRECTED_OUTPUT = {
  type: "object",
  properties: {
    [MEMBER]: {
      type: "object",
      description: "the values stored in another form than they were sent; absent when there are none",
      properties: {
        corrections: {
          type: "array",
          maxItems: CORRECTIONS_LIMIT,
          description: `the first ${CORRECTIONS_LIMIT} of them, in the order of the body`,
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "JSON Pointer into the sent body; `/files/<n>/filename` for the name of the uploaded file at place n, from 0" },
              written: { type: "string", maxLength: WRITTEN_LIMIT, description: `the stored value; absent when it is longer than ${WRITTEN_LIMIT} characters` },
              changes: { type: "array", items: { type: "string", enum: [...CORRECTION_CHANGES] } },
              removed: { type: "array", maxItems: REMOVED_LIMIT, items: { type: "string" }, description: "the control characters that were removed, such as U+0007, each once" },
            },
            required: ["path", "changes"],
          },
        },
        total: { type: "integer", description: "how many there are, also those the list leaves out" },
      },
      required: ["corrections", "total"],
    },
  },
  required: [],
} satisfies JsonSchema;

/** `schema`, the `output` of a step that answers through {@link withCorrections}, with the member `_corrected`; in a schema with `oneOf`, each of its branches has it. */
export function correctedOutput(schema: JsonSchema): JsonSchema {
  if (Array.isArray(schema.oneOf)) return { ...schema, oneOf: schema.oneOf.map((branch: unknown) => (isRecord(branch) ? correctedOutput(branch) : branch)) };
  return { ...schema, properties: { ...(isRecord(schema.properties) ? schema.properties : {}), ...CORRECTED_OUTPUT.properties }, ...(schema.required === undefined ? { required: [] } : {}) };
}

/** The JSON Pointer to the place the `keys` lead to. */
export function pointerTo(...keys: ReadonlyArray<string | number>): string {
  return keys.map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

const unescaped = (key: string): string => key.replaceAll("~1", "/").replaceAll("~0", "~");

function keysOf(pointer: string): string[] {
  return pointer.split("/").slice(1).map(unescaped);
}

function fieldOf({ path }: { path: string }): string {
  const end = path.indexOf("/", 1);
  return unescaped(path.slice(1, end < 0 ? undefined : end));
}

/**
 * The first {@link CORRECTIONS_LIMIT} of `list` in the order `body` holds the fields `field` names; those of one field
 * keep their order, and those of a field the body does not have come last.
 */
export function firstInBody<T>(body: Readonly<Record<string, unknown>>, list: readonly T[], field: (one: T) => string | undefined): T[] {
  const places = new Map(Object.keys(body).map((key, i) => [key, i]));
  const placeOf = (one: T): number => places.get(field(one) ?? "") ?? places.size;
  return [...list].sort((a, b) => placeOf(a) - placeOf(b)).slice(0, CORRECTIONS_LIMIT);
}

function valueAt(value: unknown, keys: readonly string[]): unknown {
  return keys.reduce((inside: unknown, key) => (isRecord(inside) && Object.hasOwn(inside, key) ? inside[key] : Array.isArray(inside) ? inside[Number(key)] : undefined), value);
}

const fits = (value: unknown): value is string => typeof value === "string" && value.length <= WRITTEN_LIMIT;

function correctionOf({ path, value, changes, removed }: CorrectedAt): Correction {
  return { path, ...(fits(value) ? { written: value } : {}), changes, ...(removed === undefined ? {} : { removed }) };
}

function correctedLine(ctx: Context, one: CorrectedAt): Omit<CorrectedLine, "reason" | "document"> {
  const keys = keysOf(one.path);
  const field = one.sent?.field ?? keys[0];
  const sent = one.sent?.value ?? valueAt(ctx.payload, keys);
  return { ...(field === undefined ? {} : { field }), ...(fits(sent) ? { value: sent } : {}), ...correctionOf(one) };
}

function joined(earlier: Correction, later: Correction): Correction {
  const removed = [...new Set([...(earlier.removed ?? []), ...(later.removed ?? [])])].slice(0, REMOVED_LIMIT);
  return {
    path: later.path,
    ...(later.written === undefined ? {} : { written: later.written }),
    changes: CORRECTION_CHANGES.filter((change) => earlier.changes.includes(change) || later.changes.includes(change)),
    ...(removed.length === 0 ? {} : { removed }),
  };
}

function merged(before: NotedCorrections | undefined, added: readonly Correction[]): NotedCorrections {
  const entries = new Map((before?.corrections ?? []).map((one) => [one.path, one]));
  const paths = new Map(before?.paths);
  const counts = { "edge-white-space": 0, "control-characters": 0, "unicode-form": 0, "address-form": 0, shortened: 0, ...before?.changes };
  for (const one of added) {
    const known = paths.get(one.path);
    const fresh = one.changes.filter((change) => !known?.includes(change));
    for (const change of fresh) counts[change] += 1;
    paths.set(one.path, [...(known ?? []), ...fresh]);
    const earlier = entries.get(one.path);
    if (earlier !== undefined) entries.set(one.path, joined(earlier, one));
    else if (known === undefined) entries.set(one.path, one);
  }
  return { corrections: [...entries.values()], total: paths.size, changes: counts, paths };
}

function closingLine({ total, changes }: NotedCorrections): Omit<CorrectedMoreLine, "reason" | "document"> {
  const each = CORRECTION_CHANGES.filter((change) => changes[change] > 0);
  return {
    value: `${total} corrected values, each as sent in the file`,
    written: `each as stored in the entry; changes: ${each.map((change) => `${changes[change]} ${change}`).join(", ")}`,
    total,
    counts: Object.fromEntries(each.map((change) => [change, changes[change]])),
  };
}

/**
 * `ctx` with every value of `list` that was changed noted for the answer of the write: the first
 * {@link CORRECTIONS_LIMIT} in the order of the body one by one, all of them in the total. A value noted before is one
 * entry with every change of both and the value stored last. `list` holds the values of one field in the order that
 * field holds them. In the run of an import, whose answer nobody reads, the same ones become
 * lines of the job's report ({@link CorrectedLine}) with the value of the file, about `document`, `params.id` unless
 * given; when there are more, a last line ({@link CorrectedMoreLine}) gives the number of all and how many have each change.
 * Called with the context the values were sent in, before a corrected payload replaces them.
 */
export function noteCorrections(ctx: Context, list: readonly CorrectedAt[], document: string = ctx.params.id ?? ""): Context {
  const changed = list.filter(({ changes }) => changes.length > 0);
  if (changed.length === 0) return ctx;
  const first = firstInBody(ctx.payload, changed, fieldOf);
  const noted = merged(ctx.corrections, changed.map(correctionOf));
  const corrections: NotedCorrections = { ...noted, corrections: firstInBody(ctx.payload, noted.corrections, fieldOf) };
  for (const one of first) ctx.transferJob?.report({ reason: "corrected", document, ...correctedLine(ctx, one) });
  if (corrections.total > CORRECTIONS_LIMIT) ctx.transferJob?.report({ reason: "corrected-more", document, ...closingLine(corrections) });
  return { ...ctx, corrections };
}

/** `result`, the answer of a write, with everything the steps of the run have noted under `_corrected`; `result` itself when they noted nothing. */
export function withCorrections<T extends object>(ctx: Pick<Context, "corrections">, result: T): T & { _corrected?: Corrections } {
  if (ctx.corrections === undefined) return result;
  const { corrections, total } = ctx.corrections;
  return { ...result, [MEMBER]: { corrections, total } };
}

/** A pipeline that corrects a value without saying so in its answer; shaped for `kestrel.warn`. */
export interface UnmergedCorrections {
  /**
   * `corrections-not-answered`: no step adds them to the answer, or a later one replaces it. `corrections-cut`: a step
   * at the end takes them out for some callers. `corrections-not-reported`: a job runs the pipeline, where nobody reads
   * the answer, and the start of the job does not correct the values, or no step names the pipeline it starts.
   */
  check: "corrections-not-answered" | "corrections-cut" | "corrections-not-reported";
  pipeline: string;
  message: string;
  hint: string;
}

function declaresMember(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (isRecord(schema.properties) && Object.hasOwn(schema.properties, MEMBER)) return true;
  return [schema.oneOf, schema.anyOf].some((branches) => Array.isArray(branches) && branches.some(declaresMember));
}

const declaresWrite = ({ description }: PipelineStepManifest, key: string): boolean => description.writes.some((write) => write === key || write === `${key}?`);
const readsNotes = ({ description }: PipelineStepManifest): boolean => description.reads.includes(NOTES_CORRECTIONS);
const answersMember = ({ description }: PipelineStepManifest): boolean => declaresMember(description.output ?? description.extendsOutput);
const UNTOLD = "is not told that a value was stored in another form than it was sent";

const writesPayload = ({ description }: PipelineStepManifest): boolean => description.writes.some((write) => write === "payload" || write === "payload?" || write.startsWith("payload."));

function tooLate(keeper: PipelineStepManifest, step: PipelineStepManifest): Pick<UnmergedCorrections, "message" | "hint"> {
  return {
    message: `${keeper.spec} has kept the corrections with the job before it, so the user who started the job ${UNTOLD}`,
    hint: `run ${step.spec} in front of ${keeper.spec}, in the pipeline the job is derived from in front of the atomic group of the write`,
  };
}

function unreported(pipelines: readonly PipelineManifest[], pipeline: string): Pick<UnmergedCorrections, "message" | "hint"> | null {
  const starts = pipelines.flatMap(({ name, steps }) => (name === pipeline ? [] : steps.flatMap(({ spec }, i) => (stepTargetOf(spec) === pipeline ? [{ name, spec, corrects: steps.slice(0, i + 1).some((step) => declaresWrite(step, NOTES)) }] : []))));
  const silent = starts.find(({ corrects }) => !corrects);
  if (silent !== undefined) {
    return {
      message: `${silent.spec} in "${silent.name}" does not correct them before the job runs, so the user who starts the job ${UNTOLD}`,
      hint: `in "${silent.name}", correct the values with noteCorrections() in or in front of ${silent.spec}, so that the job gets the corrected ones and the answer of the start names them`,
    };
  }
  if (starts.length > 0) return null;
  return {
    message: `no step of another pipeline names "${pipeline}" in its argument, so there is no start to be seen whose answer tells the user`,
    hint: `give the step that starts the job the name of the pipeline as its argument, as in <step>:${pipeline}, and correct the values with noteCorrections() in that step or in front of it; leave the pipeline out when nothing starts the job`,
  };
}

type Fate = { answered: false; replacedBy?: string } | { answered: true; cutBy?: { spec: string; audiences: string[] } };

function fateOf(steps: readonly PipelineStepManifest[], from: number): Fate {
  const signedIn = steps.some((step) => step.description.security === "required" && step.name !== "authz.require");
  let fate: Fate = { answered: false };
  for (const step of steps.slice(from)) {
    const { spec, description } = step;
    if (answersMember(step)) fate = { answered: true };
    else if (description.output !== undefined && fate.answered) fate = { answered: false, replacedBy: spec };
    if (description.narrows === undefined || !fate.answered) continue;
    const audiences = Object.entries(description.narrows.answers).flatMap(([audience, paths]) => (paths.includes(MEMBER) || (signedIn && audience === "anonymous") ? [] : [audience]));
    if (audiences.length > 0) fate = { answered: true, cutBy: { spec, audiences } };
  }
  return fate;
}

/**
 * Every step that notes corrections, of the module `module` or of any, in a pipeline whose answer does not carry them:
 * no step from it on adds `_corrected`, a later one replaces the answer, or a field grant at the end leaves the member
 * out. A pipeline a job runs, with a step in front that `writes` the `actor`, has an answer nobody reads. There an import
 * reports the corrections, when that step also writes the `transferJob`; for any other job the pipeline that starts it
 * has to note them, in the step whose argument names the pipeline of the job, as in `bulk.start:<pipeline>`, or in front
 * of it; a start that does not name it is not seen. What the start cannot know, as in a text the entry itself holds, a
 * step behind this one keeps with the job: it `reads` {@link NOTES_CORRECTIONS}. A step behind that one which corrects the
 * payload, one that `writes` it as well, comes too late: it is reported, and the start is not asked. Judged from what the steps declare: a
 * step notes corrections when it `writes` {@link NOTES_CORRECTIONS} and adds them when its `output` or `extendsOutput`
 * has the member. The first step of a pipeline that adds them without noting them counts as one that corrects.
 */
export function unmergedCorrections(manifest: { pipelines: readonly PipelineManifest[] }, module?: string): UnmergedCorrections[] {
  return manifest.pipelines.flatMap(({ name: pipeline, steps }) =>
    steps.flatMap((step, i): UnmergedCorrections[] => {
      const ahead = steps.slice(0, i);
      const notes = declaresWrite(step, NOTES);
      const corrects = notes || (answersMember(step) && !ahead.some((other) => declaresWrite(other, NOTES) || answersMember(other)));
      if (!corrects || (module !== undefined && step.module !== module)) return [];
      const head = `pipeline "${pipeline}" runs ${step.spec}, which corrects sent values`;
      if (ahead.some((other) => declaresWrite(other, "actor"))) {
        const kept = ahead.some((other) => declaresWrite(other, "transferJob")) || steps.slice(i + 1).some(readsNotes);
        const keeper = writesPayload(step) ? ahead.find(readsNotes) : undefined;
        const found = kept ? null : keeper === undefined ? unreported(manifest.pipelines, pipeline) : tooLate(keeper, step);
        return found === null ? [] : [{ check: "corrections-not-reported", pipeline, message: `${head}, but for a job, where nobody reads the answer, and ${found.message}`, hint: found.hint }];
      }
      const fate = fateOf(steps, i);
      if (!fate.answered) {
        const cause = fate.replacedBy === undefined ? "no step after it adds the corrections to the answer" : `${fate.replacedBy} replaces the answer that carries the corrections`;
        const hint = notes ? `answer the write with withCorrections() and declare ${MEMBER} in the output of that step` : `take ${MEMBER} over from the answer of ${step.spec} and declare it in the output of that step, or run that step in front of ${step.spec}`;
        return [{ check: "corrections-not-answered", pipeline, message: `${head}, but ${cause}, so a caller ${UNTOLD}`, hint }];
      }
      if (fate.cutBy === undefined) return [];
      return [{ check: "corrections-cut", pipeline, message: `${head}, but the field grants of ${fate.cutBy.audiences.join(", ")} at ${fate.cutBy.spec} leave out ${MEMBER}, so such a caller ${UNTOLD}`, hint: `add ${MEMBER} to these grants` }];
    }),
  );
}
