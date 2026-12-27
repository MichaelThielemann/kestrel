import type { Manifest } from "@michaelthielemann/kestrel";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { requirement, stated } from "@michaelthielemann/kestrel-contracts/helpers/live-when";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import type { LiveWhenConfig } from "./live-when.ts";

type Pipeline = Manifest["pipelines"][number];

interface Placed {
  spec: string;
  name: string;
  type: string;
  raw: Readonly<Record<string, string>>;
  loadsEntry: boolean;
  changesWrite: boolean;
  atomic: number | undefined;
}

interface Declared {
  field: string;
  expected: unknown;
  where: string;
}

const COMPLETE = "content.complete";
const NO_STATE: ReadonlySet<string> = new Set(["initial", "origin", "address"]);
const WRITES: ReadonlySet<string> = new Set([
  "content.create",
  "content.createWithId",
  "content.set",
  "content.update",
]);
const CHANGES_WRITE: ReadonlySet<string> = new Set(["payload", "params"]);
const NO_ORIGIN = ["content.set", "content.update"];
const WRITES_OF: ReadonlyMap<string | undefined, readonly string[]> = new Map([
  [undefined, NO_ORIGIN],
  ["revision", NO_ORIGIN],
  ["new", ["content.create"]],
  ["trash", ["content.createWithId", "content.update"]],
  ["import", ["content.createWithId", ...NO_ORIGIN]],
]);
const NEEDED: ReadonlyMap<string, string> = new Map([
  [
    "content.create",
    "origin=new, or it takes params.id, which may name another document, for the one that is saved; add origin=new to its argument",
  ],
  [
    "content.createWithId",
    "origin=trash for an entry of the trash or origin=import for one of a transfer file, or it leaves an id nothing is stored under unjudged; add the one that fits",
  ],
  ["content.set", "no origin; leave it out"],
  ["content.update", "no origin, or origin=revision behind the restore of a revision; leave it out"],
]);

function placedOf(pipeline: Pipeline): Placed[] {
  return pipeline.steps.map(({ spec, name, description, atomic }) => {
    const { target, raw } = parseStepArgument(spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : "");
    return {
      spec,
      name,
      type: target,
      raw,
      loadsEntry: description.writes.includes("transferJob"),
      changesWrite: description.writes.some((key) => CHANGES_WRITE.has(key.split(/[.?]/, 1)[0] ?? key)),
      atomic,
    };
  });
}

function originProblems({ raw: { origin } }: Placed, write: Placed | undefined): string[] {
  if (write === undefined) return [];
  const carries = write.name === "content.createWithId" || origin === "trash" ? origin : undefined;
  if (carries !== undefined && write.raw.origin !== carries)
    return [
      `before ${write.spec}, which refuses an entry without a value in a required field; add origin=${carries} to ${write.spec}`,
    ];
  return carries === undefined && write.raw.origin === "trash"
    ? [`before ${write.spec}, which brings an entry of the trash back, and would refuse it for a gap; add origin=trash`]
    : [];
}

function gapProblems(steps: readonly Placed[], index: number, step: Placed): string[] {
  const write = steps.slice(index + 1).find((other) => WRITES.has(other.name) && other.type === step.type);
  if (write === undefined) return [];
  const between = steps.slice(index + 1, steps.indexOf(write)).filter((other) => other.changesWrite);
  return [
    ...between.map(
      (other) =>
        `, but ${other.spec} behind it changes what ${write.spec} writes, which nothing judges; put ${other.spec} before ${step.spec}`,
    ),
    ...(step.atomic === write.atomic
      ? []
      : [
          `outside the atomic group of ${write.spec}, so the stored document may change after it was judged; put both into one group`,
        ]),
  ];
}

function placeProblems(steps: readonly Placed[], index: number, step: Placed): string[] {
  const before = steps.slice(0, index);
  const after = steps.slice(index + 1);
  const writes = (other: Placed) => WRITES.has(other.name) && other.type === step.type;
  const write = after.find(writes);
  const late = write === undefined ? before.find(writes) : undefined;
  if (late !== undefined)
    return [`after ${late.spec}, which has stored the document unjudged; put it before ${late.spec}`];
  const foreign = write === undefined ? after.find((other) => WRITES.has(other.name)) : undefined;
  if (foreign !== undefined)
    return [
      `, but ${foreign.spec} behind it writes ${foreign.type}, which nothing judges; name the type that is written`,
    ];
  const imports = before.some((other) => other.loadsEntry);
  if (write !== undefined && WRITES_OF.get(step.raw.origin)?.includes(write.name) !== true) {
    const needed =
      write.name === "content.createWithId" && imports
        ? "origin=import, or it leaves an id nothing is stored under unjudged; add origin=import"
        : NEEDED.get(write.name);
    return [`before ${write.spec} and needs ${needed ?? ""}`];
  }
  if (step.raw.origin === "import" && !imports)
    return [
      "without a step before it that loads the entry of a transfer job, such as transfer.loadEntry, so a document with a gap would be stored offline and nobody told; leave origin=import out in a save",
    ];
  if (step.raw.origin !== "trash") return originProblems(step, write);
  const missing = [
    ...(before.some((other) => other.name === "content.loadTrash" && other.type === step.type)
      ? []
      : [`content.loadTrash:${step.type} before it`]),
    ...(after.some((other) => other.name === "content.dropTrash" && other.type === step.type)
      ? []
      : [`content.dropTrash:${step.type} after it`]),
  ];
  return missing.length === 0
    ? originProblems(step, write)
    : [
        `without ${missing.join(" and ")}, so a document with a gap would be stored and nobody told; add them in a restore, and leave origin=trash out in a save`,
      ];
}

function questionProblems(steps: readonly Placed[], index: number, step: Placed): string[] {
  const { liveField, live, initial } = step.raw;
  if (liveField === undefined || live === undefined) return [];
  const judged = steps
    .slice(index + 1)
    .find((other) => other.name === COMPLETE && other.type === step.type && other.raw.origin === "trash");
  if (judged === undefined)
    return initial === undefined
      ? []
      : [
          `, but there is no ${COMPLETE}:${step.type} with origin=trash behind it, so no entry comes back in the state ${initial}; leave initial out`,
        ];
  const asks = step.raw.address;
  const { address } = judged.raw;
  if (asks !== address)
    return [
      address === undefined
        ? `, which asks about the address ${asks ?? ""}, but ${judged.spec} does not judge it; add address=${asks ?? ""} there`
        : `, which does not ask about what the address ${address} needs, but ${judged.spec} judges it; add address=${address}`,
    ];
  if (judged.raw.initial === undefined || initial === judged.raw.initial) return [];
  return [
    `, which asks as if every live entry came back ${initial === undefined ? "live" : `in the state ${initial}`}, but ${judged.spec} brings one with a gap back in the state ${judged.raw.initial}; add initial=${judged.raw.initial}`,
  ];
}

function stateProblems(step: Placed, declared: readonly Declared[], elsewhere: Declared | undefined): string[] {
  const named = Object.entries(step.raw).find(([key]) => !NO_STATE.has(key));
  const says = ({ where, field, expected }: Declared) => `${where} names ${requirement(field, expected)}`;
  if (named === undefined) {
    const known = declared[0] ?? elsewhere;
    return known === undefined
      ? []
      : [
          `without the state of ${step.type}, so it takes a draft for live; ${says(known)}, add it with initial=<the state a document starts in>`,
        ];
  }
  const [field, live] = named;
  const other = declared.find(
    (condition) => condition.where === "liveWhen" && !(condition.field === field && stated(condition.expected, live)),
  );
  return other === undefined
    ? []
    : [`, which judges by ${field}=${live}, but ${says(other)}; both must name the same state`];
}

/**
 * Fails the boot for a pipeline in which `content.complete` would not judge what the pipeline stores: it stands behind
 * the write or outside its atomic group, a step between them changes the payload or the document, it names another type
 * or none of the states the type declares, or its origin does not fit the write. The same
 * holds for a `content.requireRestorable` before it that asks about another state than the entry comes back in, or about
 * another address.
 */
export function checkCompleteWiring(manifest: Manifest, model: ContentModel, { liveWhen }: LiveWhenConfig): void {
  const pipelines = manifest.pipelines.map((pipeline) => ({ name: pipeline.name, steps: placedOf(pipeline) }));
  const declaredOf = (type: string): Declared[] => {
    const { fields = {}, completeWhen } = model.types[type] ?? {};
    const live = Object.entries(liveWhen[type] ?? {}).filter(
      ([field]) => contentFieldDefinition(fields[field] ?? "text").type === "enum",
    );
    return [
      ...live.map(([field, expected]) => ({ field, expected, where: "liveWhen" })),
      ...(completeWhen === undefined
        ? []
        : [{ field: completeWhen.field, expected: completeWhen.equals, where: "completeWhen" }]),
    ];
  };
  const named = new Map<string, Declared>();
  for (const { name, steps } of pipelines) {
    for (const { name: step, type, raw } of steps) {
      const [status] = step === COMPLETE ? Object.entries(raw).filter(([key]) => !NO_STATE.has(key)) : [];
      if (status !== undefined && !named.has(type))
        named.set(type, { field: status[0], expected: status[1], where: `pipeline "${name}"` });
    }
  }
  const problems = pipelines.flatMap(({ name, steps }) =>
    steps.flatMap((step, index) => {
      const found =
        step.name === "content.requireRestorable"
          ? questionProblems(steps, index, step)
          : step.name === COMPLETE
            ? [
                ...placeProblems(steps, index, step),
                ...gapProblems(steps, index, step),
                ...stateProblems(step, declaredOf(step.type), named.get(step.type)),
              ]
            : [];
      return found.map(
        (problem) => `pipeline "${name}" runs ${step.spec}${problem.startsWith(",") ? "" : " "}${problem}`,
      );
    }),
  );
  if (problems.length > 0) throw new Error(`content/default: ${problems.join("; ")}`);
}
