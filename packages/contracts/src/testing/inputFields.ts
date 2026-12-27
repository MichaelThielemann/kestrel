import { deepEqual } from "../helpers/guards.ts";

/** Stands for a member that is not there: sent, the field is left out; answered, nothing is held under its name. */
export const MISSING: unique symbol = Symbol("missing");

/** One field of an input, as the comparison needs it. */
export interface InputField {
  /** Where the field is, unique among the compared ones: the step or form that takes it and the path in its input. */
  id: string;
  /** What the report counts the field under. */
  source: string;
  /** What is entered, such as an account name or a text of one line. Fields of one kind are compared with each other. */
  kind: string;
  /** Whether the declaration asks for the field. Counts for the probes that say so in `requiredCounts`. */
  required: boolean;
  /** The rules the declaration sets by name. Only fields with the same rules are compared. */
  rules?: readonly string[];
  /** The declared number of characters a text may have. */
  maxLength?: number;
  /** The JSON types the declaration takes, `integer` included. Left out, it takes any value. */
  types?: readonly string[];
  /** A value the field takes. The text probes are built around it, so it must not have an outer blank. */
  sample: unknown;
  /**
   * What a probe should come to, such as the HTML a typed text stands for. A probe with an expected answer is compared
   * with that and with no other field, so a change every field of the kind makes shows. Without one the fields are
   * compared with each other.
   */
  expected?: (probe: InputProbe) => { refused: true } | { value: unknown; corrected?: boolean } | undefined;
}

/** One value sent in place of a valid one. */
export interface InputProbe {
  /** The name a known difference and the report use. */
  name: string;
  /** Whether a required field may answer otherwise than an optional one, so that only like ones are compared. */
  requiredCounts?: true;
  /** What is sent for this field, or why the probe says nothing about it. */
  build(field: InputField): { value: unknown } | { notJudged: string };
}

/**
 * What became of a probe. The value held afterwards is compared with the one sent: `corrected` is another value and an
 * answer that says so, `changed` is another value without a word about it. Other letter case in the sample itself counts
 * at no probe, since a sample without capitals could not show it: the probe `mixed case` tells it for every field alike.
 *
 * `changed on the way in by …` is a value that already arrived changed. What the code under test did with the arrived
 * value follows after `, then`, unless it kept it.
 */
export type InputOutcome =
  | "refused"
  | "unchanged"
  | `corrected: ${string}`
  | `changed: ${string}`
  | `changed on the way in by ${string}`
  | `not judged: ${string}`;

/** The value the code under test got, where a test can see that, and what stands between it and the one entered. */
export interface InputArrival {
  value: unknown;
  /** What may have changed it, such as `the browser` or the name of a library. */
  by: string;
}

/**
 * What a test found out about one value: refused, held as `value` ({@link MISSING} for nothing), or nothing to say.
 * `corrected` is set when the answer itself told the sender that the value was corrected. With `arrived` the code under
 * test answers only for what it did with the arrived value.
 */
export type InputAnswer =
  | { refused: true; arrived?: InputArrival }
  | { value: unknown; corrected?: boolean; arrived?: InputArrival }
  | { notJudged: string };

/** The outcome of one probe at one field. */
export interface InputObservation {
  field: InputField;
  probe: InputProbe;
  outcome: InputOutcome;
  /** What {@link InputField.expected} comes to for the probe. */
  expected?: InputOutcome;
}

/** Fields that answer some probes otherwise than the rest of their kind or than expected, or change a value silently, and why that is so today. It does not say which of the answers is right. */
export interface KnownDifference {
  /** The {@link InputField.id} of each. */
  fields: readonly string[];
  /** The {@link InputProbe.name} of each. */
  probes: readonly string[];
  /** The outcome all of them have. */
  outcome: InputOutcome;
  /** What makes the fields differ, in words that need no other document. */
  reason: string;
}

/** The fields of one kind that declare different numbers of characters, and why that is so today. It does not say which number is right. */
export interface KnownLimits {
  /** The {@link InputField.kind}, followed by `, with <rules>` for fields that have rules, as a finding names it. */
  kind: string;
  /** The {@link InputField.id} of the fields that declare each number, `none` for those that declare no limit. Every number but the one in `others` is named, so two fields that swap theirs make the entry out of date. */
  limits: Readonly<Record<string, readonly string[]>>;
  /** The one number left, best the most common, and how many fields declare it. */
  others: { limit: string; fields: number };
  /** What makes the limits differ, in words that need no other document. */
  reason: string;
}

/** A difference, a silent change, an unexpected answer or different limits nobody listed, or a listed one that is not there as it is described. */
export interface InputFinding {
  problem:
    | "difference"
    | "silent-change"
    | "unexpected"
    | "limits"
    | "known-difference-changed"
    | "known-difference-gone"
    | "known-difference-without-place"
    | "known-difference-twice"
    | "known-difference-without-reason"
    | "known-limits-changed"
    | "known-limits-gone"
    | "known-limits-twice"
    | "known-limits-without-reason";
  message: string;
}

/** A value could neither be taken nor refused: the check threw, gave no answer in time, or refused the valid value. */
export class InputProbeError extends Error {
  readonly field: string;
  /** The probe, or `valid value` for the one sent before the probes. */
  readonly probe: string;

  constructor(field: string, probe: string, problem: string, options?: ErrorOptions) {
    super(`${field}, ${probe}: ${problem}`, options);
    this.name = "InputProbeError";
    this.field = field;
    this.probe = probe;
  }
}

const TEXT = "Text";
const textOf = (field: InputField): string =>
  typeof field.sample === "string" && field.sample !== "" ? field.sample : TEXT;
const lengthOf = (text: string): number => [...text].length;

function text(
  name: string,
  make: (sample: string) => string,
  options: Pick<InputProbe, "requiredCounts"> = {},
): InputProbe {
  return {
    name,
    ...options,
    build(field) {
      const value = make(textOf(field));
      return field.maxLength !== undefined && lengthOf(value) > field.maxLength
        ? { notJudged: "longer than the field takes" }
        : { value };
    },
  };
}

function foreign(type: string, value: unknown): InputProbe {
  const own = type === "number" ? ["number", "integer"] : [type];
  return {
    name: type,
    build: (field) =>
      field.types?.some((taken) => own.includes(taken)) === true ? { notJudged: "a type the field takes" } : { value },
  };
}

/** The values every field is probed with. A text probe carries the field's own sample, so only the added part decides. */
export const INPUT_PROBES: readonly InputProbe[] = [
  { name: "missing", requiredCounts: true, build: () => ({ value: MISSING }) },
  { name: "null", requiredCounts: true, build: () => ({ value: null }) },
  text("empty", () => "", { requiredCounts: true }),
  text("spaces", () => "   "),
  text("tab and line break only", () => "\t\n"),
  text("no-break space only", () => "\u00A0"),
  text("outer spaces", (sample) => `  ${sample}  `),
  text("tab", (sample) => `${sample}\t${sample}`),
  text("line break", (sample) => `${sample}\n${sample}`),
  text("CRLF", (sample) => `${sample}\r\n${sample}`),
  text("HTML", (sample) => `<b>${sample}</b>`),
  text("script", (sample) => `${sample}<script>alert(1)</script>`),
  text("special characters", (sample) => `${sample} & " ' < > \\ / % # ? { } \u00E4 \u00DF \u20AC \u{1F600}`),
  text("U+0007", (sample) => `${sample}\u0007${sample}`),
  text("U+0000", (sample) => `${sample}\u0000${sample}`),
  text("mixed case", (sample) => `${sample}${"abc".includes(sample.toLowerCase()) ? "xYz" : "aBc"}`),
  text("decomposed character", (sample) => `${sample}a\u0308`),
  text("zero-width space", (sample) => `${sample}\u200B${sample}`),
  text("unpaired surrogate", (sample) => `${sample}\uD800${sample}`),
  {
    name: "one over the limit",
    build(field) {
      if (field.maxLength === undefined) return { notJudged: "no declared limit" };
      const length = field.maxLength + 1;
      const sample = textOf(field);
      return { value: [...sample.repeat(Math.ceil(length / lengthOf(sample)))].slice(0, length).join("") };
    },
  },
  foreign("number", 42),
  foreign("boolean", true),
  foreign("array", [TEXT]),
  foreign("object", { text: TEXT }),
];

/** The values a field for dates is probed with besides {@link INPUT_PROBES}. */
export const DATE_PROBES: readonly InputProbe[] = [
  { name: "ISO date", build: () => ({ value: "2026-01-31" }) },
  { name: "ISO date and time", build: () => ({ value: "2026-01-31T12:00:00Z" }) },
];

function printed(value: unknown, sample: string): string {
  const json = JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner === "string" ? inner.replaceAll(sample, "{sample}") : inner,
  );
  return json.replace(/[^\u0020-\u007E]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function changeOf(sent: unknown, held: unknown, sample: string): string {
  if (held === MISSING) return "removed";
  if (typeof sent === "string" && typeof held === "string") {
    if (held === sent.trim()) return "trimmed";
    if (held === sent.normalize("NFC")) return "composed";
    if (held === withSample(sent.toLowerCase(), sample)) return "lower-cased";
    if (held === withSample(sent.toUpperCase(), sample)) return "upper-cased";
  }
  return `to ${printed(held, sample)}`;
}

function withSample(value: string, sample: string): string {
  return value.replace(new RegExp(sample.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"), "giu"), () => sample);
}

function changeBetween(sent: unknown, answered: unknown, sample: string): string | undefined {
  const [before, held] = [sent, answered].map((value) =>
    typeof value === "string" ? withSample(value, sample) : value === undefined ? MISSING : value,
  );
  return deepEqual(before, held) ? undefined : changeOf(before, held, sample);
}

function outcomeOf(sent: unknown, answer: InputAnswer, sample: string): InputOutcome {
  if ("notJudged" in answer) return `not judged: ${answer.notJudged}`;
  const { arrived } = answer;
  const onTheWay = arrived === undefined ? undefined : changeBetween(sent, arrived.value, sample);
  const got =
    arrived === undefined || onTheWay === undefined ? sent : arrived.value === undefined ? MISSING : arrived.value;
  const change = "refused" in answer ? undefined : changeBetween(got, answer.value, sample);
  const own: InputOutcome =
    "refused" in answer
      ? "refused"
      : change === undefined
        ? "unchanged"
        : `${answer.corrected === true ? "corrected" : "changed"}: ${change}`;
  if (arrived === undefined || onTheWay === undefined) return own;
  return `changed on the way in by ${arrived.by}: ${onTheWay}${own === "unchanged" ? "" : `, then ${own}`}`;
}

const isSilentChange = (outcome: InputOutcome): boolean =>
  outcome.startsWith("changed: ") ||
  (outcome.startsWith("changed on the way in by ") && outcome.includes(", then changed: "));

async function inTime<T>(answer: T | Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** How {@link probeInputField} runs. */
export interface ProbeOptions {
  /** Default: {@link INPUT_PROBES}. */
  probes?: readonly InputProbe[];
  /** How long `send` may take for one value. Default: 5000. */
  timeoutMs?: number;
  /** Takes a probe that got no answer, and the run goes on without an observation of it. Without it the run rejects. */
  onError?: (error: InputProbeError) => void;
}

/**
 * Sends the field's sample and then every probe, one after the other. `send` puts the value in the place of the field in
 * an otherwise valid input, runs the real check and answers what is held under the field afterwards. The sample must be
 * taken: a refused one says that the input around the field is not valid, so nothing refused later could be put down to
 * the field. A `send` that throws or takes too long counts as an {@link InputProbeError}, never as a refusal.
 */
export async function probeInputField(
  field: InputField,
  send: (value: unknown) => InputAnswer | Promise<InputAnswer>,
  options: ProbeOptions = {},
): Promise<InputObservation[]> {
  const { probes = INPUT_PROBES, timeoutMs = 5000, onError } = options;
  const ask = async (probe: string, value: unknown): Promise<InputAnswer> => {
    try {
      return await inTime(send(value), timeoutMs);
    } catch (cause) {
      throw new InputProbeError(field.id, probe, cause instanceof Error ? cause.message : String(cause), { cause });
    }
  };
  const observations: InputObservation[] = [];
  const observe = async (probe: InputProbe): Promise<InputObservation> => {
    const built = probe.build(field);
    if ("notJudged" in built) return { field, probe, outcome: `not judged: ${built.notJudged}` };
    const outcome = outcomeOf(built.value, await ask(probe.name, built.value), textOf(field));
    const expected = field.expected?.(probe);
    return {
      field,
      probe,
      outcome,
      ...(expected === undefined ? {} : { expected: outcomeOf(built.value, expected, textOf(field)) }),
    };
  };
  try {
    if ("refused" in (await ask("valid value", field.sample)))
      throw new InputProbeError(field.id, "valid value", "refused, so the input around the field is not valid");
    for (const probe of probes) {
      try {
        observations.push(await observe(probe));
      } catch (error) {
        if (onError === undefined || !(error instanceof InputProbeError)) throw error;
        onError(error);
      }
    }
  } catch (error) {
    if (onError === undefined || !(error instanceof InputProbeError)) throw error;
    onError(error);
  }
  return observations;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function grouped<T>(items: readonly T[], keyOf: (item: T) => string): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return [...groups].sort(([a], [b]) => byText(a, b));
}

function kindOf(field: InputField): string {
  const rules = [...(field.rules ?? [])].sort(byText);
  return `${field.kind}${rules.length === 0 ? "" : `, with ${rules.join(" and ")}`}`;
}

const placeOf = (field: string, probe: string): string => JSON.stringify([field, probe]);

function comparedWith({ field, probe }: InputObservation): string {
  const required = probe.requiredCounts === true ? (field.required ? ", required" : ", optional") : "";
  return `${kindOf(field)}${required}, probe "${probe.name}"`;
}

const isNotJudged = (outcome: InputOutcome): boolean => outcome.startsWith("not judged: ");

const groupsOf = (observations: readonly InputObservation[]): Array<[string, InputObservation[]]> =>
  grouped(
    observations.filter(({ outcome, expected }) => !isNotJudged(outcome) && expected === undefined),
    comparedWith,
  );

const withExpected = (observations: readonly InputObservation[]): InputObservation[] =>
  observations.filter(({ outcome, expected }) => !isNotJudged(outcome) && expected !== undefined);

const idsOf = (observations: readonly InputObservation[]): string =>
  observations
    .map(({ field }) => field.id)
    .sort(byText)
    .join(", ");

const NO_LIMIT = "none";
const byLimit = (a: string, b: string): number => (a === NO_LIMIT ? 1 : b === NO_LIMIT ? -1 : Number(a) - Number(b));

function limitsText({ limits, others }: KnownLimits): string {
  const named = Object.entries(limits).map(([limit, ids]): [string, string] => [
    limit,
    `${limit} (${[...ids].sort(byText).join(", ")})`,
  ]);
  return [...named, [others.limit, `${others.limit} for ${others.fields} more`] as const]
    .sort(([a], [b]) => byLimit(a, b))
    .map(([, text]) => text)
    .join(", ");
}

function areAsListed(found: ReadonlyMap<string, readonly InputField[]>, { limits, others }: KnownLimits): boolean {
  const named = new Map(
    [...found]
      .filter(([limit]) => limit !== others.limit)
      .map(([limit, fields]) => [limit, fields.map(({ id }) => id).sort(byText)]),
  );
  return (
    found.get(others.limit)?.length === others.fields &&
    named.size === Object.keys(limits).length &&
    Object.entries(limits).every(([limit, ids]) => deepEqual([...ids].sort(byText), named.get(limit)))
  );
}

function compareLimits(observations: readonly InputObservation[], known: readonly KnownLimits[]): InputFinding[] {
  const findings: InputFinding[] = [];
  const fields = [...new Map(observations.map(({ field }) => [field.id, field])).values()].filter(
    ({ types }) => types?.includes("string") !== false,
  );
  const differing = new Map(
    grouped(fields, kindOf).flatMap(([kind, own]) => {
      const limits = new Map(grouped(own, ({ maxLength }) => (maxLength === undefined ? NO_LIMIT : String(maxLength))));
      return limits.size > 1 ? [[kind, limits] as const] : [];
    }),
  );
  const listed = new Set<string>();
  for (const entry of known) {
    const { kind, reason } = entry;
    const found = differing.get(kind);
    if (listed.has(kind)) findings.push({ problem: "known-limits-twice", message: `${kind}: listed twice` });
    else if (found === undefined)
      findings.push({ problem: "known-limits-gone", message: `${kind}: its fields declare no different limits` });
    else if (!areAsListed(found, entry))
      findings.push({
        problem: "known-limits-changed",
        message: `${kind}: ${fieldsByLimit(found)}, listed as ${limitsText(entry)}`,
      });
    if (reason.trim() === "")
      findings.push({ problem: "known-limits-without-reason", message: `${kind}: the known limits give no reason` });
    listed.add(kind);
  }
  for (const [kind, found] of differing)
    if (!listed.has(kind)) findings.push({ problem: "limits", message: `${kind}: ${fieldsByLimit(found)}` });
  return findings;
}

function fieldsByLimit(limits: ReadonlyMap<string, readonly InputField[]>): string {
  return [...limits]
    .sort(([a], [b]) => byLimit(a, b))
    .map(
      ([limit, fields]) =>
        `${limit} (${fields
          .map(({ id }) => id)
          .sort(byText)
          .join(", ")})`,
    )
    .join(", ");
}

/**
 * Compares the outcome of each probe among the fields of one kind with the same rules, and for `requiredCounts` probes
 * among those that are required or optional alike. The fields left without the known differences must all agree, and
 * none of them may change a value silently, not even when all of them do. Every known difference must still be one, with
 * the outcome it names. A probe that is not judged at a field is not compared there. One with an expected answer is
 * compared with that alone, and a silent change that is expected is none. The numbers of characters the fields
 * of one kind declare are compared as well, with one finding for the kind.
 */
export function compareInputFields(
  observations: readonly InputObservation[],
  known: readonly KnownDifference[] = [],
  knownLimits: readonly KnownLimits[] = [],
): InputFinding[] {
  const findings = compareLimits(observations, knownLimits);
  const observed = new Map(
    observations.map((observation) => [placeOf(observation.field.id, observation.probe.name), observation]),
  );
  if (observed.size !== observations.length)
    throw new Error("two observations have the same field and probe; every field needs an id of its own");

  const listed = new Set<string>();
  const outdated = new Set<string>();
  for (const { fields, probes, outcome, reason } of known) {
    if (reason.trim() === "")
      findings.push({
        problem: "known-difference-without-reason",
        message: `${fields.join(", ")}: the known difference gives no reason`,
      });
    for (const field of fields) {
      for (const probe of probes) {
        const place = placeOf(field, probe);
        const found = observed.get(place)?.outcome;
        if (listed.has(place))
          findings.push({ problem: "known-difference-twice", message: `${field}, probe "${probe}": listed twice` });
        else if (found === undefined)
          findings.push({
            problem: "known-difference-without-place",
            message: `${field}, probe "${probe}": no such field or probe`,
          });
        else if (found !== outcome) {
          findings.push({
            problem: "known-difference-changed",
            message: `${field}, probe "${probe}": ${found}, listed as ${outcome}`,
          });
          outdated.add(place);
        } else if (isNotJudged(found))
          findings.push({
            problem: "known-difference-gone",
            message: `${field}, probe "${probe}": not judged there, so there is nothing to differ`,
          });
        listed.add(place);
      }
    }
  }

  const isListed = ({ field, probe }: InputObservation): boolean => listed.has(placeOf(field.id, probe.name));
  for (const [group, members] of groupsOf(observations)) {
    const unlisted = members.filter((member) => !isListed(member));
    const rest = grouped(unlisted, ({ outcome }) => outcome);
    if (rest.length > 1) {
      const answers = rest.map(
        ([outcome, fields]) =>
          `${outcome}: ${fields
            .map(({ field }) => field.id)
            .sort(byText)
            .join(", ")}`,
      );
      findings.push({ problem: "difference", message: `${group}\n    ${answers.join("\n    ")}` });
      continue;
    }
    const agreed = unlisted[0]?.outcome;
    if (agreed !== undefined && isSilentChange(agreed))
      findings.push({
        problem: "silent-change",
        message: `${group}\n    ${agreed}, and the answer does not say so: ${idsOf(unlisted)}`,
      });
    for (const { field, probe, outcome } of members.filter(isListed)) {
      if (
        outdated.has(placeOf(field.id, probe.name)) ||
        isSilentChange(outcome) ||
        (agreed !== undefined && agreed !== outcome)
      )
        continue;
      findings.push({
        problem: "known-difference-gone",
        message: `${field.id}, probe "${probe.name}": ${agreed === undefined ? "no field of its kind is left to differ from" : `the other fields of its kind answer ${outcome} as well`}`,
      });
    }
  }
  for (const observation of withExpected(observations).filter(isListed)) {
    const { field, probe, outcome, expected } = observation;
    if (outcome === expected && !outdated.has(placeOf(field.id, probe.name)))
      findings.push({
        problem: "known-difference-gone",
        message: `${field.id}, probe "${probe.name}": ${outcome}, as expected`,
      });
  }
  for (const [group, members] of grouped(
    withExpected(observations).filter((member) => !isListed(member) && member.outcome !== member.expected),
    comparedWith,
  )) {
    const answers = grouped(members, ({ outcome, expected }) => `${outcome}, expected ${expected}`).map(
      ([answer, own]) => `${answer}: ${idsOf(own)}`,
    );
    findings.push({ problem: "unexpected", message: `${group}\n    ${answers.join("\n    ")}` });
  }
  return findings.sort((a, b) => byText(a.problem, b.problem) || byText(a.message, b.message));
}

/** What {@link inputFieldReport} prints. */
export interface InputReport {
  title: string;
  /** What a reader must know to read the result right, such as what the run does not prove. */
  statements: readonly string[];
  fields: readonly InputField[];
  observations: readonly InputObservation[];
  findings: readonly InputFinding[];
  known: readonly KnownDifference[];
  limits: readonly KnownLimits[];
  /** What the run does not cover, by the reason. One without items is left out. */
  gaps: ReadonlyArray<{ reason: string; items: readonly string[] }>;
}

function probesByField(observations: readonly InputObservation[]): string[] {
  return grouped(observations, ({ field }) => `${kindOf(field)}: ${field.id}`).map(
    ([field, own]) =>
      `  - ${field}: ${own
        .map(({ probe }) => probe.name)
        .sort(byText)
        .join(", ")}`,
  );
}

function comparedWithNothing(observations: readonly InputObservation[]): { head: string; lines: string[] } {
  const groups = groupsOf(observations);
  const alone = groups.flatMap(([, members]) => (members.length === 1 ? members : []));
  return {
    head: `Compared with nothing: ${alone.length} of ${groups.length} groups have a single field`,
    lines: probesByField(alone),
  };
}

/**
 * The result of a run as text. The same input gives the same bytes: everything is sorted, and nothing names a time or a
 * machine. `short` prints the fields and the findings, and of every other section the number of its entries.
 */
export function inputFieldReport(
  { title, statements, fields, observations, findings, known, limits, gaps }: InputReport,
  options: { short?: boolean } = {},
): string {
  const lines = [title, ...statements, "", `Fields: ${fields.length}`];
  for (const [source, own] of grouped(fields, (field) => field.source))
    lines.push(
      `  ${source}: ${own.length} (${grouped(own, (field) => field.kind)
        .map(([kind, some]) => `${kind} ${some.length}`)
        .join(", ")})`,
    );
  lines.push("", `Findings: ${findings.length}`);
  for (const [problem, own] of grouped(findings, (finding) => finding.problem))
    lines.push(`  ${problem}`, ...own.map(({ message }) => `  - ${message}`).sort(byText));
  lines.push("");

  const section = (head: string, entries: readonly string[]): void => {
    lines.push(head);
    if (options.short !== true) lines.push(...entries, "");
  };
  const told = known.map(({ fields: own, probes, outcome, reason }) =>
    [
      `  - ${outcome} at ${[...probes].sort(byText).join(", ")}`,
      `    ${reason}`,
      ...[...own].sort(byText).map((field) => `    ${field}`),
    ].join("\n"),
  );
  section(
    `Known differences: ${known.length} (what differs and why it is so today, not which answer is right)`,
    told.sort(byText),
  );
  section(
    `Kinds with known different limits: ${limits.length}`,
    limits.map((entry) => `  - ${entry.kind}: ${limitsText(entry)}\n    ${entry.reason}`).sort(byText),
  );
  const expected = withExpected(observations);
  section(`Compared with an expected answer: ${expected.length}`, probesByField(expected));
  const single = comparedWithNothing(observations);
  section(single.head, single.lines);
  const open = gaps.filter(({ items }) => items.length > 0).sort((a, b) => byText(a.reason, b.reason));
  lines.push(`Not covered: ${open.reduce((sum, { items }) => sum + items.length, 0)}`);
  for (const { reason, items } of open)
    lines.push(
      ...(options.short === true
        ? [`  ${reason}: ${items.length}`]
        : [`  ${reason}`, ...[...items].sort(byText).map((item) => `  - ${item}`)]),
    );
  return `${lines.join("\n")}\n`;
}
