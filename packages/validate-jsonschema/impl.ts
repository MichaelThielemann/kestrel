import { watch as fsWatch } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { RestoreOmission } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { Problem, Validate, Validation } from "@michaelthielemann/kestrel-contracts/validate";
import { ADDRESS_MARK, FILLED_MARKS, HTML_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { schemaWalk, unreadMarksText, type ValuePath } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { checkAddressParts, correctAddresses, marksAddresses } from "./addresses.ts";
import { heldBackChoices, heldBounds, withoutBounds } from "./bounds.ts";
import { checkChoiceMarks, isUnoffered, unmarkedChoices, unofferedOf } from "./choices.ts";
import { addDecimalsKeyword } from "./decimals.ts";
import { nullForEmptyTexts, type PartCheck } from "./emptyTexts.ts";
import { prepareRecord } from "./evaluated.ts";
import { collectInLists, withErrorLists, type ErrorList, type IsNeeded } from "./errorList.ts";
import { compileWithGaps, FILLED_KEYWORD, type CompiledWithGaps } from "./gaps.ts";
import { compilePattern, matchesPattern, PatternError, schemaPatterns, unfollowedRefs } from "./patterns.ts";
import { isNode, targetOf, unescapePointer, type Node } from "./pointer.ts";
import { addRulesKeyword } from "./rules.ts";
import {
  cleanHtml,
  HtmlReading,
  sanitizeBySchema,
  textsWithLoss,
  type CleanedHtml,
  type UncleanText,
} from "./sanitize.ts";
import { inspectRest, omissionsIn, type RestoredInspection, type StoredOrigin } from "./restored.ts";
import { declaredPart, undeclaredParts, unreadOf } from "./undeclared.ts";
import { mixedTexts } from "./unions.ts";
import { htmlFields, type HtmlField } from "./writes.ts";
import { measure, SIZE_LIMITS } from "./measure.ts";
import { format, LISTED } from "./problems.ts";

export { measure };

export type { Problem, Validation };
export type { UncleanText };
export {
  fieldText,
  htmlFields,
  uncleanedWrites,
  type HtmlField,
  type UncleanedWrite,
  type WritingManifest,
} from "./writes.ts";

export { SIZE_LIMITS };

export interface Config {
  schemas: Record<string, string | Record<string, unknown>>;
  maxDepth: number;
  maxNodes: number;
  watch?: boolean;
  /** Per `<type>.<field>` the reason why pipelines may store its HTML as it was sent; see `Validator.rawHtml`. */
  rawHtml?: Readonly<Record<string, string>>;
}

/** A property the schema does not allow: `path` is the object that carries it (`/` for the root), in the form of `Problem.path`. */
export interface UnknownProperty {
  path: string;
  property: string;
}

/** A value `sanitize` refuses to read: over `maxDepth`, `maxNodes` or the length of its paths. The message says which. */
export class ValueTooLarge extends Error {
  override name = "ValueTooLarge";
}

export interface Inspection extends Validation {
  unknownProperties: UnknownProperty[];
  /** How many problems the value has, set where `problems` names only the first of them. */
  total?: number;
  /** Set where the value has so many problems that `total` is only the number of those read. */
  atLeast?: true;
  /** Where a stored value stands that its choice does not offer, as JSON Pointers into the inspected value; missing when there is none. */
  unoffered?: string[];
  /** Set when a rule had to read HTML that cleaning refuses; `problems` then names that text only. */
  refused?: MarkupRefused;
}

export interface Validator extends Validate, Completeness {
  inspect(target: string, value: unknown): Inspection;
  /**
   * The check of a value that is written back as it was stored: `inspect`, but what the schema does not declare refuses
   * nothing. With `trash` a bound of the schema and the options of a choice refuse nothing either; `unoffered` names the
   * values that are not offered. Throws when the schema does not compile without them.
   */
  restoredInspector(target: string, origin: StoredOrigin): (value: unknown) => RestoredInspection;
  /** What `sanitize` and `restoredInspector` would refuse of `value`, which an entry of the trash holds, so that the entry can come back without it: see `omissionsIn` of `./restored.ts`. A value over the size limits is not looked into. */
  omissions(target: string, value: unknown): RestoreOmission[];
  /** `value` cleaned where its schema marks HTML, see `sanitizeBySchema` of `./sanitize.ts`. Throws `MarkupRefused` of `kestrel-contracts/helpers/markup`, as `sanitizeHtml` does, and {@link ValueTooLarge} for a value it does not read. */
  sanitize(
    target: string,
    value: unknown,
    onChange?: (path: ValuePath, cleaned: CleanedHtml) => void,
    origin?: StoredOrigin,
  ): unknown;
  sanitizeHtml(html: string, keepsAddresses?: boolean): CleanedHtml;
  /** Whether the schema of `target` marks an address with `x-kestrel-address`. */
  marksAddresses(target: string): boolean;
  /** `value` with the marked addresses corrected, as `correctAddresses` of `./addresses.ts` does; a value over the size limits stays. */
  correctAddresses(target: string, value: unknown, isRestored?: boolean): { value: unknown; corrected: CorrectedAt[] };
  /** The findings of a schema that is valid but can change plain text: see {@link mixedTexts}. */
  warnings(): ModuleWarningInput[];
  /** The fields whose schema marks HTML, as the schemas were when the module was set up. */
  htmlFields: readonly HtmlField[];
  /** The fields the site states as storing HTML as it was sent, each with its reason. A cleaning step cleans them nevertheless. */
  rawHtml: Readonly<Record<string, string>>;
  close(): void;
}

export class SchemaLoadError extends Error {}

function inAlternative(root: unknown, schemaPath: string): boolean {
  let node = root;
  const segments = schemaPath
    .replace(/^#\/?/, "")
    .split("/")
    .filter((segment) => segment !== "")
    .map(unescapePointer);
  for (const segment of segments) {
    if (segment === "anyOf") return true;
    if (segment === "oneOf" && !(isNode(node) && node.discriminator !== undefined)) return true;
    node = isNode(node) ? node[segment] : undefined;
  }
  return false;
}

function unknownPropertiesOf(errors: readonly ErrorObject[], root: unknown): UnknownProperty[] {
  const found = new Map<string, UnknownProperty>();
  for (const e of errors) {
    if (found.size >= LISTED) break;
    if (e.keyword !== "additionalProperties" || inAlternative(root, e.schemaPath)) continue;
    const property = String((e.params as { additionalProperty?: string }).additionalProperty);
    const path = e.instancePath === "" ? "/" : e.instancePath;
    found.set(`${path}|${property}`, { path, property });
  }
  return [...found.values()];
}

function resolveLocal(root: Node, node: unknown): Node | undefined {
  if (!isNode(node)) return undefined;
  const ref = node.$ref;
  if (typeof ref !== "string") return node;
  return boundaryCast<Node | undefined>(targetOf(root, ref), "json");
}

export function withDiscriminators(schema: unknown): unknown {
  const root = boundaryCast<Node>(structuredClone(schema), "json");
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!isNode(node)) return;
    const n = node;
    const branches = Array.isArray(n.oneOf) ? n.oneOf.map((b) => resolveLocal(root, b)) : [];
    if (
      branches.length > 0 &&
      (n.type === undefined || n.type === "object") &&
      branches.every((b) => {
        if (b === undefined) return false;
        const type = boundaryCast<Node | undefined>(b.properties, "json")?.type;
        if (typeof type !== "object") return false;
        return boundaryCast<Node>(type, "json").const !== undefined;
      })
    ) {
      n.discriminator = { propertyName: "type" };
      n.type = "object";
      for (const b of boundaryCast<Node[]>(branches, "json")) {
        const required = Array.isArray(b.required) ? boundaryCast<string[]>(b.required, "json") : [];
        if (!required.includes("type")) b.required = [...required, "type"];
      }
    }
    for (const v of Object.values(n)) visit(v);
  };
  visit(root);
  return root;
}

const ASCENDING_KEYWORD = "x-kestrel-ascending";

function ordered(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b)) return b >= a;
  if (typeof a === "string" && typeof b === "string") return b >= a;
  return true;
}

interface AscendingValidate {
  (names: unknown, data: unknown, parent?: unknown, ctx?: { instancePath: string }): boolean;
  errors?: ErrorObject[];
}

const validateAscending: AscendingValidate = (names, data, _parent, ctx) => {
  const errors: ErrorObject[] = [];
  validateAscending.errors = errors;
  if (!isNode(data) || Array.isArray(data) || !Array.isArray(names)) return true;
  const base = ctx === undefined ? "" : ctx.instancePath;
  for (let i = 1; i < names.length; i += 1) {
    const earlier = String(names[i - 1]);
    const later = String(names[i]);
    if (ordered(data[earlier], data[later])) continue;
    errors.push({
      keyword: ASCENDING_KEYWORD,
      instancePath: `${base}/${later.replaceAll("~", "~0").replaceAll("/", "~1")}`,
      schemaPath: "",
      params: { earlier, later },
      message: `must not be smaller than "${earlier}"`,
    });
  }
  return errors.length === 0;
};

let zoneSpellings: Map<string, string> | undefined;

function canonicalSpelling(value: string): string | undefined {
  zoneSpellings ??= new Map([...Intl.supportedValuesOf("timeZone"), "UTC"].map((zone) => [zone.toLowerCase(), zone]));
  return zoneSpellings.get(value.toLowerCase());
}

function isTimeZoneName(value: string): boolean {
  if (value.trim() !== value || value === "" || /^[+-]/.test(value)) return false;
  try {
    const resolved = new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
    if (resolved !== value && resolved.toLowerCase() === value.toLowerCase()) return false;
    const spelled = canonicalSpelling(value);
    return spelled === undefined || spelled === value;
  } catch {
    return false;
  }
}

function newAjv(reading: HtmlReading, isNeeded: IsNeeded): Ajv2020 {
  const engine = (pattern: string) => ({ ...compilePattern(pattern), toString: () => pattern });
  const regExp = Object.assign(engine, { code: "compilePattern" });
  const ajv = collectInLists(
    new Ajv2020({
      allErrors: true,
      strict: false,
      allowUnionTypes: true,
      discriminator: true,
      verbose: true,
      code: { regExp, process: withErrorLists },
    }),
    isNeeded,
  );
  addFormats.default(ajv);
  ajv.addFormat("html", () => true);
  ajv.addFormat("timezone", isTimeZoneName);
  ajv.addKeyword({
    keyword: ASCENDING_KEYWORD,
    type: "object",
    schemaType: "array",
    errors: true,
    validate: validateAscending,
    metaSchema: { type: "array", minItems: 2, items: { type: "string" } },
  });
  addRulesKeyword(ajv, reading);
  addDecimalsKeyword(ajv);
  return ajv;
}

interface Compiled extends CompiledWithGaps {
  schema: Record<string, unknown>;
  unbounded: () => CompiledWithGaps;
}

function checkPatterns(schema: Record<string, unknown>): void {
  for (const { place, pattern } of schemaPatterns(schema)) {
    try {
      compilePattern(pattern);
    } catch (err) {
      throw new Error(
        `the pattern at ${place} does not compile: ${err instanceof Error ? err.message : String(err)}; write it in RE2 syntax`,
        { cause: err },
      );
    }
  }
}

function compileChecked(schema: Record<string, unknown>): CompiledWithGaps {
  try {
    const reading = new HtmlReading();
    const isWhole = unmarkedChoices(schema).length > 0;
    const ajv = newAjv(reading, (error) => error.keyword === FILLED_KEYWORD || isUnoffered(error, isWhole));
    prepareRecord(ajv, schema);
    return compileWithGaps(ajv, boundaryCast<object>(withDiscriminators(schema), "json"), reading);
  } catch (err) {
    if (!(err instanceof PatternError)) throw err;
    const refs = unfollowedRefs(schema);
    const place =
      refs.length === 0
        ? ""
        : `; the $ref at ${refs.join(", ")} cannot be followed to say where it stands; refer by a JSON pointer such as #/$defs/name`;
    throw new Error(
      `the pattern ${JSON.stringify(err.pattern)} does not compile: ${err.message}; write it in RE2 syntax${place}`,
      { cause: err },
    );
  }
}

function checkMarks(schema: Record<string, unknown>): void {
  const unread = schemaWalk(schema, matchesPattern).unread([HTML_MARK, ADDRESS_MARK, ...FILLED_MARKS]);
  if (unread.length > 0) throw new Error(unreadMarksText(unread));
  checkAddressParts(schema);
  checkChoiceMarks(schema);
}

function compileSchema(schema: Record<string, unknown>): Compiled {
  checkPatterns(schema);
  const compiled = compileChecked(schema);
  checkMarks(schema);
  let unbounded: CompiledWithGaps | undefined;
  return { schema, ...compiled, unbounded: () => (unbounded ??= compileChecked(withoutBounds(schema))) };
}

function compiledOrNull(schema: Record<string, unknown>): CompiledWithGaps | null {
  try {
    return compileChecked(schema);
  } catch {
    return null;
  }
}

function accepts(compiled: CompiledWithGaps | null, value: unknown): boolean {
  try {
    return compiled !== null && compiled.judge(value) === undefined;
  } catch {
    return false;
  }
}

function passes(
  build: (schema: Record<string, unknown>) => CompiledWithGaps | null,
): (schema: Record<string, unknown>, value: unknown) => boolean {
  const built = new WeakMap<Record<string, unknown>, CompiledWithGaps | null>();
  return (schema, value) => {
    const known = built.get(schema);
    const compiled = known === undefined ? build(schema) : known;
    if (known === undefined) built.set(schema, compiled);
    return accepts(compiled, value);
  };
}

const isValid = passes(compiledOrNull);
const isRestorable = passes((schema) => compiledOrNull(withoutBounds(schema)));

/**
 * The texts of a stored `value` that lose something when `validate.sanitize` cleans it. A value that no longer fits the
 * schema, such as one saved before an `enum` was narrowed, is searched in every branch of a union it may have been
 * saved for; so is every value of a schema that does not compile. `schema` must not change any more.
 */
export function uncleanTexts(schema: Record<string, unknown>, value: unknown): UncleanText[] {
  return textsWithLoss(schema, value, !isValid(schema, value));
}

function partCheckOf(schema: Record<string, unknown>): PartCheck {
  const named = Object.fromEntries(
    ["$defs", "definitions"].flatMap((keyword) => (Object.hasOwn(schema, keyword) ? [[keyword, schema[keyword]]] : [])),
  );
  return (part) => {
    const compiled = compiledOrNull({ ...named, allOf: [part] });
    return compiled === null ? null : (value) => accepts(compiled, value);
  };
}

/** `value` as {@link Validator.withoutEmptyTexts} answers it for a target with this `schema`, which must not change any more. */
export function withoutEmptyTexts(schema: Record<string, unknown>, value: unknown): unknown {
  return nullForEmptyTexts(
    schema,
    value,
    (one) => isValid(schema, one),
    (one) => isRestorable(schema, one),
    partCheckOf(schema),
  );
}

async function loadSchema(path: string): Promise<Compiled> {
  return compileSchema(boundaryCast<Record<string, unknown>>(JSON.parse(await readFile(path, "utf8")), "json"));
}

const APART =
  "tell the branches of the union apart by a const or an enum under one property, such as type, that they require";

function mixedTextWarnings(target: string, schema: Record<string, unknown>): ModuleWarningInput[] {
  const { found, isComplete } = mixedTexts(schema);
  const warnings = found.map(({ union, html, plain }) => ({
    check: "html-or-plain-text",
    message: `${target}: a text that can match two branches of the union at ${union} is HTML at ${html} and plain text at ${plain}, so it is cleaned as HTML, which changes plain text such as "a <b"`,
    hint: `${APART}, or give the plain text a property of its own; where the text is HTML in both, mark it with format: "html" in both`,
  }));
  if (isComplete) return warnings;
  return [
    ...warnings,
    {
      check: "html-or-plain-text",
      message: `${target}: the check for plain text that is cleaned as HTML did not finish, because the unions of the schema have too many combinations of branches, so such a text can be missing here`,
      hint: APART,
    },
  ];
}

const WATCH_DEBOUNCE_MS = 100;
const RELOAD_RETRY_DELAY_MS = 250;

function choiceWarnings(target: string, schema: Record<string, unknown>): ModuleWarningInput[] {
  const place = heldBackChoices(schema);
  if (place === undefined) return [];
  return [
    {
      check: "choice-mark",
      message: `${target}: a restore from the trash judges the options marked x-kestrel-choice, so an option that is not offered now is refused there, because the condition at ${place} can depend on them`,
      hint: "let then and else ask only for filled places and bounds, or let the if ask only for the const of type, with no choice on type, or write the rule without if, not and dependentSchemas",
    },
  ];
}

function boundWarnings(target: string, schema: Record<string, unknown>): ModuleWarningInput[] {
  const place = heldBounds(schema);
  if (place === undefined) return [];
  return [
    {
      check: "bound-in-union",
      message: `${target}: a restore from the trash judges the bounds in the union at ${place}, so a value over one is refused there, because nothing else tells its branches apart`,
      hint: APART,
    },
  ];
}

function checkRawHtml(
  rawHtml: Readonly<Record<string, string>>,
  schemas: Config["schemas"],
  fields: readonly HtmlField[],
): void {
  for (const target of Object.keys(rawHtml)) {
    if (!Object.hasOwn(schemas, target))
      throw new SchemaLoadError(
        `validate/jsonschema: rawHtml names "${target}", for which schemas has no entry; correct the name or remove it`,
      );
    if (!fields.some((field) => field.target === target))
      throw new SchemaLoadError(
        `validate/jsonschema: rawHtml names "${target}", whose schema marks nothing with ${HTML_MARK.name}, so there is nothing to state; remove it`,
      );
  }
}

export async function createValidator(config: Config, root: string, logger: Logger): Promise<Validator> {
  const compiled = new Map<string, Compiled>();
  const paths = new Map<string, string>();

  for (const [target, source] of Object.entries(config.schemas)) {
    if (!/^[a-z][a-z0-9_]*\.[a-z][A-Za-z0-9_]*$/.test(target))
      throw new SchemaLoadError(`validate/jsonschema: target "${target}" must look like "<type>.<field>"`);
    if (typeof source !== "string") {
      try {
        compiled.set(target, compileSchema(structuredClone(source)));
      } catch (err) {
        throw new SchemaLoadError(
          `validate/jsonschema: invalid inline schema for ${target}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }
    const path = resolve(root, source);
    paths.set(target, path);
    try {
      compiled.set(target, await loadSchema(path));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isReadOrParseError =
        err instanceof SyntaxError || boundaryCast<NodeJS.ErrnoException>(err, "host").code !== undefined;
      if (isReadOrParseError)
        throw new SchemaLoadError(`validate/jsonschema: cannot read schema for ${target} at ${path}: ${message}`);
      throw new SchemaLoadError(`validate/jsonschema: invalid schema for ${target} at ${path}: ${message}`);
    }
  }

  const fields = htmlFields([...compiled].map(([target, { schema }]) => [target, schema] as const));
  const rawHtml = config.rawHtml ?? {};
  checkRawHtml(rawHtml, config.schemas, fields);

  async function reloadTarget(target: string): Promise<void> {
    const path = paths.get(target);
    if (!path) return;
    try {
      compiled.set(target, await loadSchema(path));
      return;
      // eslint-disable-next-line no-empty -- a failed first read is retried below
    } catch {}
    await new Promise((r) => setTimeout(r, RELOAD_RETRY_DELAY_MS));
    try {
      compiled.set(target, await loadSchema(path));
    } catch (err) {
      logger.error(`validate/jsonschema: failed to reload schema for ${target}, keeping previous schema`, {
        target,
        path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const reloadChains = new Map<string, Promise<void>>();
  function scheduleReload(target: string): void {
    const chained = (reloadChains.get(target) ?? Promise.resolve()).then(() => reloadTarget(target));
    reloadChains.set(target, chained);
  }

  const dirWatchers = new Map<string, ReturnType<typeof fsWatch>>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  if (config.watch) {
    const byDir = new Map<string, Array<{ target: string; base: string }>>();
    for (const [target, path] of paths) {
      const dir = dirname(path);
      const entries = byDir.get(dir) ?? [];
      entries.push({ target, base: basename(path) });
      byDir.set(dir, entries);
    }
    for (const [dir, entries] of byDir) {
      try {
        const watcher = fsWatch(dir, { persistent: false }, (_event, filename) => {
          if (!filename) return;
          for (const { target, base } of entries) {
            if (filename !== base) continue;
            const timer = debounceTimers.get(target);
            if (timer) clearTimeout(timer);
            debounceTimers.set(
              target,
              setTimeout(() => {
                debounceTimers.delete(target);
                scheduleReload(target);
              }, WATCH_DEBOUNCE_MS),
            );
          }
        });
        watcher.on("error", (err) => {
          logger.error("validate/jsonschema: watch error", {
            path: dir,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        dirWatchers.set(dir, watcher);
      } catch (err) {
        logger.error("validate/jsonschema: could not watch directory", {
          path: dir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  function compiledFor(target: string): Compiled {
    const found = compiled.get(target);
    if (found === undefined) throw new Error(`validate/jsonschema: no schema for "${target}"`);
    return found;
  }

  function tooLargeOf(value: unknown): string | undefined {
    const size = measure(value);
    if (size.depth > config.maxDepth)
      return `nesting deeper than ${config.maxDepth}; take out lists and objects that only wrap others, or raise maxDepth`;
    if (size.nodes > config.maxNodes)
      return `more than ${config.maxNodes} nodes; spread the content over several entries, or raise maxNodes`;
    const unread = unreadOf(size, config);
    return unread === undefined ? undefined : `${unread.cause}; ${unread.fix}`;
  }

  const isUnread = (value: unknown): boolean => unreadOf(measure(value), config) !== undefined;

  function inspect(
    target: string,
    value: unknown,
    { judge, checked }: CompiledWithGaps = compiledFor(target),
    listed: number = LISTED,
    read: (errors: ErrorList) => void = () => {},
  ): Inspection {
    const tooLarge = tooLargeOf(value);
    if (tooLarge !== undefined)
      return { ok: false, problems: [{ path: "/", message: tooLarge }], unknownProperties: [] };
    let errors: ErrorList | undefined;
    try {
      errors = judge(value);
    } catch (thrown) {
      if (!(thrown instanceof MarkupRefused)) throw thrown;
      return {
        ok: false,
        problems: [{ path: thrown.path === "" ? "/" : thrown.path, message: thrown.message }],
        unknownProperties: [],
        refused: thrown,
      };
    }
    if (errors === undefined) return { ok: true, problems: [], unknownProperties: [] };
    read(errors);
    return { ok: false, ...format(errors, listed), unknownProperties: unknownPropertiesOf(errors.held(), checked) };
  }

  function inspectTrashed(target: string, value: unknown, listed: number): Inspection {
    const { schema, unbounded } = compiledFor(target);
    let unoffered: string[] = [];
    const judged = inspect(target, value, undefined, listed, (errors) => {
      unoffered = unofferedOf(errors.held(), unmarkedChoices(schema).length > 0);
    });
    if (judged.ok) return judged;
    const stored = inspect(target, value, unbounded(), listed);
    return stored.ok && unoffered.length > 0 ? { ...stored, unoffered } : stored;
  }

  function restoredInspector(
    target: string,
    origin: StoredOrigin,
    listed: number = LISTED,
  ): (value: unknown) => RestoredInspection {
    if (origin === "trash") compiledFor(target).unbounded();
    const judge = (value: unknown): Inspection =>
      origin === "trash" ? inspectTrashed(target, value, listed) : inspect(target, value, undefined, listed);
    return (value) => {
      const judged = judge(value);
      if (judged.ok || unreadOf(measure(value), config) !== undefined) return judged;
      return inspectRest(compiledFor(target).schema, value, judged, judge);
    };
  }

  return {
    targets: () => [...compiled.keys()],
    sanitize: (target, value, onChange, origin) => {
      const tooLarge = tooLargeOf(value);
      if (tooLarge !== undefined) throw new ValueTooLarge(tooLarge);
      return sanitizeBySchema(compiledFor(target).schema, value, onChange, false, origin);
    },
    sanitizeHtml: cleanHtml,
    marksAddresses: (target) => marksAddresses(compiledFor(target).schema),
    correctAddresses(target, value, isRestored) {
      if (isUnread(value)) return { value, corrected: [] };
      return correctAddresses(compiledFor(target).schema, target.slice(target.indexOf(".") + 1), value, isRestored);
    },
    warnings: () =>
      [...compiled].flatMap(([target, { schema }]) => [
        ...mixedTextWarnings(target, schema),
        ...choiceWarnings(target, schema),
        ...boundWarnings(target, schema),
      ]),
    htmlFields: fields,
    rawHtml,
    inspect: (target, value) => inspect(target, value),
    restoredInspector: (target, origin) => restoredInspector(target, origin),
    omissions(target, value) {
      if (unreadOf(measure(value), config) !== undefined) return [];
      return omissionsIn(
        target.slice(target.indexOf(".") + 1),
        compiledFor(target).schema,
        value,
        restoredInspector(target, "trash", Number.POSITIVE_INFINITY),
      );
    },
    check(target, value) {
      const { ok, problems, total, atLeast } = inspect(target, value, compiledFor(target), Number.POSITIVE_INFINITY);
      return {
        ok,
        problems:
          atLeast === true
            ? [
                ...problems,
                { path: "/", message: `and more that were not read, at least ${String(total)} problems in all` },
              ]
            : problems,
      };
    },
    gaps(target, value, limit) {
      const { findGaps } = compiledFor(target);
      if (!Number.isInteger(limit) || limit < 0)
        throw new Error(`validate/jsonschema: the limit of paths must be a whole number from 0, not ${limit}`);
      if (findGaps === undefined || value === null || value === undefined) return { paths: [], total: 0 };
      return isUnread(value) ? { paths: [""].slice(0, limit), total: 1 } : findGaps(value, limit);
    },
    withoutEmptyTexts(target, value) {
      const { schema, ...compiled } = compiledFor(target);
      if (isUnread(value)) return value;
      return nullForEmptyTexts(
        schema,
        value,
        (one) => accepts(compiled, one),
        (one) => accepts(compiled.unbounded(), one),
        partCheckOf(schema),
      );
    },
    withoutUndeclared(target, value) {
      const { schema, ...compiled } = compiledFor(target);
      return declaredPart(schema, value, measure(value), config, (one) => accepts(compiled, one));
    },
    undeclared(target, value, limit) {
      const { schema, ...compiled } = compiledFor(target);
      return undeclaredParts(schema, value, limit, measure(value), config, (one) => accepts(compiled, one));
    },
    close() {
      for (const watcher of dirWatchers.values()) watcher.close();
      dirWatchers.clear();
      for (const timer of debounceTimers.values()) clearTimeout(timer);
      debounceTimers.clear();
    },
  };
}
