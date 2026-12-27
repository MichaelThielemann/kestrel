import type { Manifest, PipelineManifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import { contentChangeOf, isContentWrite } from "@michaelthielemann/kestrel-contracts/helpers/content-writes";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { stepTargetOf } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";
import { isSchemaNode, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { HTML_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk, type SchemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { loadsStored } from "./argument.ts";
import { matchesPattern } from "./patterns.ts";

const MODULE = "validate/jsonschema";
const KESTREL_PACKAGE = "@michaelthielemann/kestrel-";
const CHECK = "validate.check";
const CLEAN = "validate.sanitize";
const CLEAN_TEXT = "validate.sanitizeHtml";
const PAYLOAD = "the payload";

/** A field whose schema marks HTML with `format: "html"`. */
export interface HtmlField {
  /** `<type>.<field>`. */
  target: string;
  type: string;
  field: string;
  /** Whether the schema takes nothing but a text. */
  text: boolean;
  /** Whether `validate.sanitize` cleans the value whenever it is a text; false when the mark stands only inside an object or a list. */
  cleansText: boolean;
}

/** The part of a manifest {@link uncleanedWrites} reads. */
export type WritingManifest = Pick<Manifest, "modules" | "pipelines" | "triggers">;

/** A pipeline that stores an {@link HtmlField} and does not check and clean it, or not for certain. */
export interface UncleanedWrite {
  target: string;
  pipeline: string;
  /** The step that stores the field. */
  step: string;
  /** False when the declarations of the steps leave open whether the field is accepted, checked or cleaned. */
  certain: boolean;
  /** Whether the steps of `hint` go inside an atomic group, because the step that brings the entry is in it. */
  inGroup: boolean;
  /** Whether a step of `hint` takes an `origin`, because the pipeline brings a stored entry back. */
  takesOrigin: boolean;
  /** What is wrong and why. */
  message: string;
  /** What to do about it. */
  hint: string;
}

function isText({ type, anyOf }: SchemaNode): boolean {
  if (type === undefined && Array.isArray(anyOf)) {
    const values = anyOf.filter((branch) => !(isSchemaNode(branch) && branch.type === "null"));
    return values.length > 0 && values.every((branch) => isSchemaNode(branch) && isText(branch));
  }
  return (
    type === "string" ||
    (Array.isArray(type) && type.includes("string") && type.every((one) => one === "string" || one === "null"))
  );
}

function cleansText(walk: SchemaWalk): boolean {
  let isMarked = false;
  walk.mapStrings("", (text, judges) => {
    isMarked = judges.some((judge) => judge.some(HTML_MARK.marks));
    return text;
  });
  return isMarked;
}

/** The fields among `schemas`, keyed by `<type>.<field>`, whose schema marks HTML anywhere. */
export function htmlFields(schemas: Iterable<readonly [target: string, schema: SchemaNode]>): HtmlField[] {
  return [...schemas].flatMap(([target, schema]) => {
    const walk = schemaWalk(schema, matchesPattern);
    if (!walk.nodes().some(({ node }) => HTML_MARK.marks(node))) return [];
    const dot = target.indexOf(".");
    return [
      {
        target,
        type: target.slice(0, dot),
        field: target.slice(dot + 1),
        text: isText(schema),
        cleansText: cleansText(walk),
      },
    ];
  });
}

/** `the field "body" of "notes"`. */
export function fieldText({ type, field }: Pick<HtmlField, "type" | "field">): string {
  return `the field "${field}" of "${type}"`;
}

const declares = (step: PipelineStepManifest, ...paths: string[]): boolean =>
  step.description.writes.some((write) => paths.includes(write));

const isMarkedText = (node: SchemaNode): boolean =>
  HTML_MARK.marks(node) ||
  (Array.isArray(node.anyOf) && node.anyOf.some((branch) => isSchemaNode(branch) && isMarkedText(branch)));

type TakenText = "html" | "plain";

function textTakenBy(
  { module, description }: PipelineStepManifest,
  { field }: HtmlField,
  kestrel: ReadonlySet<string>,
): TakenText | undefined {
  const properties = description.input?.properties;
  const declared: unknown = isRecord(properties) && Object.hasOwn(properties, field) ? properties[field] : undefined;
  if (!isSchemaNode(declared) || !isText(declared)) return undefined;
  return isMarkedText(declared) || !kestrel.has(module) ? "html" : "plain";
}

type StepTest = (step: PipelineStepManifest) => boolean;

const runs =
  (name: string, arg: string): StepTest =>
  (step) =>
    step.name === name && stepTargetOf(step.spec) === arg;

interface Cleaning {
  spec: string;
  isDoneBy: StepTest;
}

function cleaningsFor({ html, taken, isHtmlText }: Judged): Cleaning[] {
  const marked = { spec: `${CLEAN}:${html.target}`, isDoneBy: runs(CLEAN, html.target) };
  const whole = { spec: `${CLEAN_TEXT}:${html.field}`, isDoneBy: runs(CLEAN_TEXT, html.field) };
  const either = {
    spec: marked.spec,
    isDoneBy: (step: PipelineStepManifest) => marked.isDoneBy(step) || whole.isDoneBy(step),
  };
  if (taken === undefined) return isHtmlText && !html.cleansText ? [marked, whole] : [html.text ? either : marked];
  if (html.cleansText) return [either];
  return taken === "html" ? [whole] : [];
}

function rewrittenBy(
  step: PipelineStepManifest,
  { field }: HtmlField,
  kestrel: ReadonlySet<string>,
): string | undefined {
  if (step.module === MODULE) return undefined;
  const own = `payload.${field}`;
  const written = step.description.writes.find(
    (write) => write === own || write === `${own}?` || write.startsWith(`${own}.`),
  );
  if (written !== undefined) return written.replace(/\?$/, "");
  const all = kestrel.has(step.module) ? ["payload"] : ["payload", "payload?", "payload.*"];
  return declares(step, ...all) ? PAYLOAD : undefined;
}

type Accepts = "yes" | "no" | "open";

function accepts(step: PipelineStepManifest, { type, field }: HtmlField, contentModules: ReadonlySet<string>): Accepts {
  if (stepTargetOf(step.spec) !== type) return "no";
  const content = contentChangeOf(step, contentModules) === "write";
  const { input } = step.description;
  if (!content && (input === undefined || contentModules.has(step.module) || !isContentWrite(step.description)))
    return "no";
  const properties = input?.properties;
  if (typeof properties === "object" && properties !== null && Object.hasOwn(properties, field))
    return content ? "yes" : "open";
  return input?.additionalProperties === false ? "no" : "open";
}

function carriesNoEntry(
  { name }: PipelineManifest,
  ahead: readonly PipelineStepManifest[],
  html: HtmlField,
  kestrel: ReadonlySet<string>,
  { modules, triggers }: WritingManifest,
): boolean {
  if (ahead.some((step) => rewrittenBy(step, html, kestrel) !== undefined || declares(step, "payload?"))) return false;
  if (triggers.http.some(({ pipeline }) => pipeline === name)) return false;
  const events = triggers.events.filter(({ pipeline }) => pipeline === name);
  if (events.length === 0 && !triggers.crons.some(({ pipeline }) => pipeline === name)) return false;
  const notices = new Set(modules.filter((module) => kestrel.has(module.name)).flatMap(({ emits }) => emits));
  return events.every(({ event }) => notices.has(event));
}

const lastOf = (steps: readonly PipelineStepManifest[], matches: StepTest): number =>
  steps.map(matches).lastIndexOf(true);

const listed = (steps: readonly string[]): string =>
  steps.length < 2 ? steps.join("") : `${steps.slice(0, -1).join(", ")} and ${steps.at(-1)}`;

function placeFor(behind: PipelineStepManifest | undefined, write: PipelineStepManifest): string {
  const step = behind ?? write;
  const isOutside = step.atomic !== undefined && (behind === undefined || step.atomic !== write.atomic);
  return `${behind === undefined ? "in front of" : "behind"} ${isOutside ? "the atomic group of " : ""}${step.spec}`;
}

interface Judged {
  pipeline: PipelineManifest;
  ahead: readonly PipelineStepManifest[];
  write: PipelineStepManifest;
  html: HtmlField;
  isOpen: boolean;
  taken: TakenText | undefined;
  isHtmlText: boolean;
  kestrel: ReadonlySet<string>;
}

type Verdict = Omit<UncleanedWrite, "target" | "pipeline" | "step" | "takesOrigin">;

const STATED = "name the field with the reason in rawHtml of validate-jsonschema";
const TRUSTED = `or, when the HTML comes from a system you trust, ${STATED}`;

function restoring(spec: string, { ahead, html }: Judged): string {
  if (loadsStored(ahead, "trash", html.type)) return `${spec}?origin=trash`;
  return loadsStored(ahead, "revision", html.type) && !spec.startsWith(`${CLEAN_TEXT}:`)
    ? `${spec}?origin=revision`
    : spec;
}

function checkSpec(judged: Judged): string {
  return restoring(`${CHECK}:${judged.html.target}`, judged);
}

function ownWriterOf({ ahead, html, kestrel }: Judged): { step: PipelineStepManifest; written: string } | undefined {
  return ahead
    .flatMap((step) => {
      const written = rewrittenBy(step, html, kestrel);
      return written === undefined || written === PAYLOAD ? [] : [{ step, written }];
    })
    .at(-1);
}

function cleaningAdvice(
  judged: Judged,
  todo: readonly Cleaning[],
  checked: PipelineStepManifest | undefined,
  entry: PipelineStepManifest | undefined,
): Pick<Verdict, "hint" | "inGroup"> {
  const { write, taken } = judged;
  const [check, clean, behind] = [checkSpec(judged), todo.map(({ spec }) => restoring(spec, judged)), checked ?? entry];
  const steps = checked !== undefined ? [...clean, check] : taken !== undefined ? clean : [check, ...clean, check];
  return {
    hint: `add ${listed(steps)} ${placeFor(behind, write)}`,
    inGroup: behind?.atomic !== undefined && behind.atomic === write.atomic,
  };
}

function uncheckedWrite(judged: Judged, cleaning: PipelineStepManifest, tooEarly: string | undefined): Verdict {
  const { pipeline, write, html, isOpen } = judged;
  const check = checkSpec(judged);
  const certain = tooEarly === undefined && !isOpen && ownWriterOf(judged) === undefined;
  const add = `add ${check} in front of ${cleaning.spec} and behind it`;
  return {
    certain,
    inGroup: cleaning.atomic !== undefined,
    message: `pipeline "${pipeline.name}" cleans ${fieldText(html)} with ${cleaning.spec} but ${tooEarly ?? `does not run ${check} before ${write.spec}`}, so HTML in a value of another shape, such as a list where the schema has a text, ${certain ? "would" : "may"} be stored as it was sent`,
    hint: certain ? `${add}, ${TRUSTED}` : add,
  };
}

function uncleanWrite(
  judged: Judged,
  missing: readonly Cleaning[],
  advice: Pick<Verdict, "hint" | "inGroup">,
): Verdict {
  const { pipeline, ahead, write, html, taken, isOpen } = judged;
  const without = `without ${listed(missing.map(({ spec }) => spec))} before it`;
  const passing = ahead.filter(runs(CLEAN, html.target)).at(-1);
  const passed = `pipeline "${pipeline.name}" cleans ${fieldText(html)} with ${passing?.spec}, which leaves a text as it was sent, since the schema marks HTML with ${HTML_MARK.name} only inside an object or a list, and runs ${write.spec}`;
  const stores =
    passing === undefined
      ? `pipeline "${pipeline.name}" runs ${write.spec}, which stores ${fieldText(html)}, ${without}`
      : `${passed}${taken === undefined ? "" : ", which takes a text only,"} ${without}`;
  const hint =
    passing === undefined
      ? advice.hint
      : `${advice.hint}, or mark the text in the schema with ${HTML_MARK.name} as well`;
  const own = ownWriterOf(judged);
  if (own !== undefined) {
    return {
      ...advice,
      certain: false,
      message: `${stores}; ${own.step.spec} writes ${own.written} before it, and its declaration does not say whether it cleans the HTML`,
      hint: `${hint}, or, when ${own.step.name} cleans every HTML in the field, name the field in rawHtml of validate-jsonschema with that as the reason`,
    };
  }
  if (isOpen) {
    return {
      ...advice,
      hint,
      certain: false,
      message: `${passing === undefined ? `pipeline "${pipeline.name}" runs ${write.spec}` : passed} ${without}; the step does not declare which fields it takes, so it may store HTML in ${fieldText(html)} as it was sent, and whatever shows what it stored, such as the preview of a working copy, shows that HTML`,
    };
  }
  return {
    ...advice,
    certain: true,
    message: `${stores}${passing === undefined ? `, although the schema of the field marks HTML with ${HTML_MARK.name}` : ""}, so a script would be stored as it was sent`,
    hint: `${hint}, ${TRUSTED}`,
  };
}

function judge(judged: Judged): Verdict | null {
  const { pipeline, ahead, write, html, taken, kestrel } = judged;
  const cleanings = cleaningsFor(judged).map((cleaning) => ({ ...cleaning, at: lastOf(ahead, cleaning.isDoneBy) }));
  const broughtAt = lastOf(ahead, (step) => rewrittenBy(step, html, kestrel) !== undefined);
  const checkedAt = lastOf(ahead, runs(CHECK, html.target));
  const missing = cleanings.filter(({ at }) => at === -1);
  const early = cleanings.filter(({ at }) => at !== -1 && at < broughtAt);
  const [entry, check, cleaning] = [
    ahead[broughtAt],
    ahead[checkedAt],
    ahead[Math.max(...(early.length > 0 ? early : cleanings).map(({ at }) => at))],
  ];
  const again = entry === undefined ? "" : `${entry.spec} writes ${rewrittenBy(entry, html, kestrel)} again`;
  const isChecked = checkedAt > broughtAt;
  const advice = cleaningAdvice(judged, [...missing, ...early], isChecked ? check : undefined, entry);
  if (missing.length > 0) return uncleanWrite(judged, missing, advice);
  if (cleaning === undefined) return null;
  if (early.length > 0)
    return {
      ...advice,
      certain: false,
      message: `pipeline "${pipeline.name}" cleans ${fieldText(html)} with ${cleaning.spec}, but ${again} behind it, so ${write.spec} may store HTML that was not cleaned`,
    };
  if (isChecked || taken !== undefined) return null;
  return uncheckedWrite(
    judged,
    cleaning,
    check === undefined ? undefined : `runs ${check.spec} too early, since ${again} behind it`,
  );
}

/**
 * Every step that stores one of `fields` in a pipeline that does not check and clean it before, judged from what the steps
 * declare. A field is clean when `validate.sanitize:<type>.<field>` or, where the schema or the `input` of the write takes a
 * text only, `validate.sanitizeHtml:<field>` stands before the write, and `validate.check:<type>.<field>` before or behind
 * it: the cleaning leaves a value of another shape than the schema has as it is, and only the check refuses it. A write that
 * declares the field as a text in its `input` refuses such a value itself and needs no check. Where
 * {@link HtmlField.cleansText} does not hold, the schema takes a text and does not mark it. Then the write decides: a text
 * it declares with `format: "html"`, as `content-default` does for a `richtext` field, needs `validate.sanitizeHtml`, and any
 * other text is plain and needs nothing, unless the module does not come with Kestrel and says nothing about it. A step
 * that stores a text with HTML and leaves its `input` open needs both cleanings.
 *
 * It is certain when a step of a `content@1` provider names the field in its `input` and one of the two is missing. It is
 * not certain when another step before it declares that it writes the field or a part of it, when a step behind them writes
 * the field or the whole `payload` again, and when the step that stores belongs to another module or leaves its `input`
 * open. `payload?` counts as such a write for a step that does not come with Kestrel, and never as one that cleans.
 *
 * A write is left out when the payload is still the one of the trigger and that is no entry: a cron hands over nothing,
 * and an event a Kestrel package raises on its own (`emits`) names what happened. A write through `content@1` outside a
 * pipeline is not seen, and neither is an entry a program hands to `kestrel.run` for a pipeline that only has a cron.
 */
export function uncleanedWrites(fields: readonly HtmlField[], manifest: WritingManifest): UncleanedWrite[] {
  const contentModules = new Set(
    manifest.modules.filter(({ provides }) => provides.includes("content@1")).map(({ name }) => name),
  );
  const kestrel = new Set(
    manifest.modules.filter(({ use }) => use.startsWith(KESTREL_PACKAGE)).map(({ name }) => name),
  );
  const steps = manifest.pipelines.flatMap((pipeline) => pipeline.steps);
  const htmlTexts = new Set(
    fields.filter((html) =>
      steps.some(
        (step) => textTakenBy(step, html, kestrel) === "html" && accepts(step, html, contentModules) === "yes",
      ),
    ),
  );
  return manifest.pipelines.flatMap((pipeline) =>
    pipeline.steps.flatMap((write, i) =>
      fields.flatMap((html) => {
        const accepted = accepts(write, html, contentModules);
        const ahead = pipeline.steps.slice(0, i);
        if (accepted === "no" || carriesNoEntry(pipeline, ahead, html, kestrel, manifest)) return [];
        const found = judge({
          pipeline,
          ahead,
          write,
          html,
          isOpen: accepted === "open",
          taken: textTakenBy(write, html, kestrel),
          isHtmlText: htmlTexts.has(html),
          kestrel,
        });
        return found === null
          ? []
          : [
              {
                target: html.target,
                pipeline: pipeline.name,
                step: write.spec,
                takesOrigin: found.hint.includes("?origin="),
                ...found,
              },
            ];
      }),
    ),
  );
}
