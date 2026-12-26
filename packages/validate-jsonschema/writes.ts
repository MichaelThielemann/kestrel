import type { Manifest, PipelineManifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import { contentChangeOf, isContentWrite } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { stepTargetOf } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";
import type { SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { HTML_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { matchesPattern } from "./patterns.ts";

const MODULE = "validate/jsonschema";
const KESTREL_PACKAGE = "@michaelthielemann/kestrel-";

/** A field whose schema marks HTML with `format: "html"`. */
export interface HtmlField {
  /** `<type>.<field>`. */
  target: string;
  type: string;
  field: string;
  /** Whether the value itself is the HTML text, so that `validate.sanitizeHtml:<field>` cleans it as well. */
  text: boolean;
}

/** The part of a manifest {@link uncleanedWrites} reads. */
export type WritingManifest = Pick<Manifest, "modules" | "pipelines" | "triggers">;

/** A pipeline that stores an {@link HtmlField} and does not clean it, or not for certain. */
export interface UncleanedWrite {
  target: string;
  pipeline: string;
  /** The step that stores the field. */
  step: string;
  /** False when the declarations of the steps leave open whether the field is accepted or cleaned. */
  certain: boolean;
  /** What is wrong and why. */
  message: string;
  /** What to do about it. */
  hint: string;
}

function isText({ type }: SchemaNode): boolean {
  return type === "string" || (Array.isArray(type) && type.includes("string") && type.every((one) => one === "string" || one === "null"));
}

/** The fields among `schemas`, keyed by `<type>.<field>`, whose schema marks HTML anywhere. */
export function htmlFields(schemas: Iterable<readonly [target: string, schema: SchemaNode]>): HtmlField[] {
  return [...schemas].flatMap(([target, schema]) => {
    if (!schemaWalk(schema, matchesPattern).nodes().some(({ node }) => HTML_MARK.marks(node))) return [];
    const dot = target.indexOf(".");
    return [{ target, type: target.slice(0, dot), field: target.slice(dot + 1), text: isText(schema) }];
  });
}

/** `the field "body" of "notes"`. */
export function fieldText({ type, field }: Pick<HtmlField, "type" | "field">): string {
  return `the field "${field}" of "${type}"`;
}

const declares = (step: PipelineStepManifest, ...paths: string[]): boolean => step.description.writes.some((write) => paths.includes(write));

function cleans(step: PipelineStepManifest, { target, field, text }: HtmlField): boolean {
  const [name, arg] = [step.name, stepTargetOf(step.spec)];
  return (name === "validate.sanitize" && arg === target) || (text && name === "validate.sanitizeHtml" && arg === field);
}

function writesField(step: PipelineStepManifest, { field }: HtmlField): boolean {
  return step.module !== MODULE && declares(step, `payload.${field}`, `payload.${field}?`);
}

type Accepts = "yes" | "no" | "open";

function accepts(step: PipelineStepManifest, { type, field }: HtmlField, contentModules: ReadonlySet<string>): Accepts {
  if (stepTargetOf(step.spec) !== type) return "no";
  const content = contentChangeOf(step, contentModules) === "write";
  const { input } = step.description;
  if (!content && (input === undefined || contentModules.has(step.module) || !isContentWrite(step.description))) return "no";
  const properties = input?.properties;
  if (typeof properties === "object" && properties !== null && Object.hasOwn(properties, field)) return content ? "yes" : "open";
  return input?.additionalProperties === false ? "no" : "open";
}

function carriesNoEntry({ name }: PipelineManifest, ahead: readonly PipelineStepManifest[], html: HtmlField, { modules, triggers }: WritingManifest): boolean {
  if (ahead.some((step) => declares(step, "payload", "payload?") || writesField(step, html))) return false;
  if (triggers.http.some(({ pipeline }) => pipeline === name)) return false;
  const events = triggers.events.filter(({ pipeline }) => pipeline === name);
  if (events.length === 0 && !triggers.crons.some(({ pipeline }) => pipeline === name)) return false;
  const notices = new Set(modules.filter(({ use }) => use.startsWith(KESTREL_PACKAGE)).flatMap(({ emits }) => emits));
  return events.every(({ event }) => notices.has(event));
}

function placeFor(ahead: readonly PipelineStepManifest[], write: PipelineStepManifest, { target }: HtmlField): string {
  const behind = ahead.filter((step) => declares(step, "payload") || (step.name === "validate.check" && stepTargetOf(step.spec) === target)).at(-1);
  if (behind !== undefined) return `behind ${behind.spec}`;
  return write.atomic === undefined ? `in front of ${write.spec}` : `in front of the atomic group of ${write.spec}`;
}

function judge(pipeline: PipelineManifest, ahead: readonly PipelineStepManifest[], write: PipelineStepManifest, html: HtmlField, accepted: Exclude<Accepts, "no">): UncleanedWrite | null {
  const clean = `validate.sanitize:${html.target}`;
  const found = { target: html.target, pipeline: pipeline.name, step: write.spec, certain: false };
  const cleaning = ahead.filter((step) => cleans(step, html)).at(-1);
  if (cleaning !== undefined) {
    const later = ahead.slice(ahead.indexOf(cleaning) + 1).filter((step) => declares(step, "payload") || writesField(step, html)).at(-1);
    if (later === undefined) return null;
    const what = declares(later, "payload") ? "the payload" : `payload.${html.field}`;
    return {
      ...found,
      message: `pipeline "${pipeline.name}" cleans ${fieldText(html)} with ${cleaning.spec}, but ${later.spec} writes ${what} again behind it, so ${write.spec} may store HTML that was not cleaned`,
      hint: `run ${clean} behind ${later.spec}`,
    };
  }
  const runs = `pipeline "${pipeline.name}" runs ${write.spec}`;
  const add = `add ${clean} ${placeFor(ahead, write, html)}`;
  const own = ahead.filter((step) => writesField(step, html)).at(-1);
  if (own !== undefined) {
    return {
      ...found,
      message: `${runs}, which stores ${fieldText(html)}, without ${clean} before it; ${own.spec} writes payload.${html.field} before it, and its declaration does not say whether it cleans the HTML`,
      hint: `${add}, or, when ${own.name} cleans every HTML in the field, name the field in rawHtml of validate-jsonschema with that as the reason`,
    };
  }
  if (accepted === "open") {
    return {
      ...found,
      message: `${runs} without ${clean} before it; the step does not declare which fields it takes, so it may store HTML in ${fieldText(html)} as it was sent, and whatever shows what it stored, such as the preview of a working copy, shows that HTML`,
      hint: add,
    };
  }
  return {
    ...found,
    certain: true,
    message: `${runs}, which stores ${fieldText(html)}, without ${clean} before it, although the schema of the field marks HTML with ${HTML_MARK.name}, so a script would be stored as it was sent`,
    hint: `${add}, or, when the HTML comes from a system you trust, name the field with the reason in rawHtml of validate-jsonschema`,
  };
}

/**
 * Every step that stores one of `fields` in a pipeline that does not clean it before, judged from what the steps
 * declare. It is certain when a step of a `content@1` provider names the field in its `input` and neither
 * `validate.sanitize:<type>.<field>` nor, for a field that is one text, `validate.sanitizeHtml:<field>` stands before it.
 * It is not certain when another step before it declares that it writes exactly that field, when a step behind the
 * cleaning writes the field or the whole `payload` again, and when the step that stores belongs to another module or
 * leaves its `input` open. A step that declares no more than `payload` or `payload?` does not count as one that cleans.
 *
 * A write is left out when the payload is still the one of the trigger and that is no entry: a cron hands over nothing,
 * and an event a Kestrel package raises on its own (`emits`) names what happened. A write through `content@1` outside a
 * pipeline is not seen.
 */
export function uncleanedWrites(fields: readonly HtmlField[], manifest: WritingManifest): UncleanedWrite[] {
  const contentModules = new Set(manifest.modules.filter(({ provides }) => provides.includes("content@1")).map(({ name }) => name));
  return manifest.pipelines.flatMap((pipeline) =>
    pipeline.steps.flatMap((write, i) =>
      fields.flatMap((html) => {
        const accepted = accepts(write, html, contentModules);
        const ahead = pipeline.steps.slice(0, i);
        if (accepted === "no" || carriesNoEntry(pipeline, ahead, html, manifest)) return [];
        const found = judge(pipeline, ahead, write, html, accepted);
        return found === null ? [] : [found];
      }),
    ),
  );
}
