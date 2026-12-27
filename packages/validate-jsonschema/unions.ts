import { isSchemaNode, typeTag, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { HTML_MARK } from "@michaelthielemann/kestrel-contracts/helpers/schema-marks";
import { schemaWalk, type SchemaWalk } from "@michaelthielemann/kestrel-contracts/helpers/schema-walk";
import { matchesPattern } from "./patterns.ts";

/** A text two branches of a union can judge, by the places in the schema: the union, where the one branch says the text is HTML, and where the value the other branch matches has it as plain text. */
export interface MixedText {
  union: string;
  html: string;
  plain: string;
}

/** The answer of {@link mixedTexts}. */
export interface MixedTexts {
  /** One for each place that says HTML, with the first place that says plain text. */
  found: MixedText[];
  /** Whether every combination of branches was compared; `false` when the limit ended it before. */
  isComplete: boolean;
  /** How many nodes and branches were looked at. */
  steps: number;
}

interface Union {
  branches: readonly unknown[];
  isTagged: boolean;
}

type Kind = "string" | "object" | "array";

interface Match {
  kind: Kind;
  must: ReadonlySet<SchemaNode>;
  may: ReadonlySet<SchemaNode>;
  required: ReadonlySet<string>;
  fixed: ReadonlyMap<string, readonly unknown[]>;
}

interface Position {
  judges: ReadonlyMap<SchemaNode, string | undefined>;
  matches: Generator<Match, undefined>;
}

interface Draft {
  queue: SchemaNode[];
  unions: Union[];
  must: Set<SchemaNode>;
  may: Set<SchemaNode>;
  required: Set<string>;
}

const KINDS: readonly Kind[] = ["string", "object", "array"];
const STEP_LIMIT = 1_000_000;
const ANYTHING: SchemaNode = {};
const LEADING_ON = ["properties", "patternProperties", "additionalProperties", "prefixItems", "items"];

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const valuesOf = (value: unknown): unknown[] => (isSchemaNode(value) ? Object.values(value) : []);
const keysOf = (value: unknown): string[] => (isSchemaNode(value) ? Object.keys(value) : []);
const isScalar = (value: unknown): boolean => value !== undefined && (typeof value !== "object" || value === null);
const typesOf = ({ type }: SchemaNode): readonly unknown[] => (Array.isArray(type) ? type : [type]);
const allows = (node: SchemaNode, kind: Kind): boolean => node.type === undefined || typesOf(node).includes(kind);
const schemasOf = (values: readonly unknown[]): SchemaNode[] =>
  values.flatMap((value) => (value === true ? [ANYTHING] : isSchemaNode(value) ? [value] : []));

function leadingToHtml(walk: SchemaWalk, nodes: readonly SchemaNode[]): ReadonlySet<SchemaNode> {
  const parents = new Map<SchemaNode, SchemaNode[]>();
  for (const node of nodes) {
    const parts = [
      walk.chainOf(node)[1],
      ...["allOf", "anyOf", "oneOf", "prefixItems"].flatMap((name) => list(node[name])),
      ...valuesOf(node.properties),
      ...valuesOf(node.patternProperties),
      node.additionalProperties,
      node.items,
    ];
    for (const part of parts.filter(isSchemaNode)) parents.set(part, [...(parents.get(part) ?? []), node]);
  }
  const found = new Set(nodes.filter(HTML_MARK.marks));
  for (const node of found) for (const parent of parents.get(node) ?? []) found.add(parent);
  return found;
}

function numbering(walk: SchemaWalk, nodes: Iterable<SchemaNode>): (node: SchemaNode) => number {
  const numbers = new Map<SchemaNode | string, number>();
  const known = (name: SchemaNode | string): number => numbers.get(name) ?? numbers.set(name, numbers.size).size - 1;
  const targetOf = (node: SchemaNode): SchemaNode =>
    walk.chainOf(node).find((part) => Object.keys(part).some((name) => name !== "$ref")) ?? node;
  const listed = new Map<SchemaNode, number>();
  for (const node of nodes) {
    const keywords = Object.keys(node);
    const isList = keywords.length === 1 && ["oneOf", "anyOf"].includes(keywords[0] ?? "");
    listed.set(
      node,
      known(
        isList
          ? JSON.stringify([
              keywords[0],
              ...schemasOf(Object.values(node).flatMap(list)).map((branch) => known(targetOf(branch))),
            ])
          : node,
      ),
    );
  }
  return (node) => listed.get(targetOf(node)) ?? known(node);
}

function unionsOf(walk: SchemaWalk, node: SchemaNode): Union[] {
  const hasTag = (branch: unknown): boolean =>
    isSchemaNode(branch) && walk.chainOf(branch).some((part) => isScalar(typeTag(part)));
  const [one, any] = [list(node.oneOf), list(node.anyOf)];
  return [
    { branches: one, isTagged: one.every(hasTag) },
    { branches: any, isTagged: false },
  ].filter(({ branches }) => branches.length > 0);
}

/**
 * The texts of `schema` that a value can hold as plain text and that cleaning takes for HTML, because another branch of
 * a union the value can match marks them with `format: "html"`, so that cleaning changes plain text. A text no schema
 * the value matches names is left out. `limit` bounds the steps, which grow with the schema while the branches of its
 * unions are told apart, and with the number of their combinations otherwise.
 */
export function mixedTexts(schema: SchemaNode, limit = STEP_LIMIT): MixedTexts {
  const walk = schemaWalk(schema, matchesPattern);
  const places = new Map(walk.nodes().map(({ node, place }) => [node, place]));
  const [root = ANYTHING] = places.keys();
  const leads = leadingToHtml(walk, [...places.keys()]);
  const numberOf = numbering(walk, places.keys());
  const keyOf = (nodes: Iterable<SchemaNode>): string =>
    [...new Set([...nodes].map(numberOf))].sort((a, b) => a - b).join();
  const found = new Map<SchemaNode, MixedText>();
  let steps = 0;
  const isSpent = (): boolean => steps > limit;

  const matchesIn = ({ must, may, required }: Draft): Match[] => {
    const fixed = new Map<string, readonly unknown[]>();
    for (const { name, values } of [...must].flatMap((node) => walk.fixedOf(node)))
      fixed.set(name, fixed.get(name)?.filter((value) => values.includes(value)) ?? values);
    const isNoObject = [...fixed].some(([name, values]) => values.length === 0 && required.has(name));
    const kinds = KINDS.filter(
      (kind) => !(kind === "object" && isNoObject) && [...must].every((node) => allows(node, kind)),
    );
    return kinds.map((kind) => ({ kind, must, may, required, fixed }));
  };

  const reachAll = (branches: readonly unknown[], reached: Set<SchemaNode>): void => {
    const queue = schemasOf(branches);
    for (let node = queue.pop(); node !== undefined && !isSpent(); node = queue.pop()) {
      steps += 1;
      if (reached.has(node)) continue;
      reached.add(node);
      queue.push(...schemasOf([walk.chainOf(node)[1], ...list(node.allOf), ...list(node.anyOf), ...list(node.oneOf)]));
    }
  };

  const matchesOf = function* (must: readonly SchemaNode[], may: readonly SchemaNode[]): Generator<Match, undefined> {
    const open: Draft[] = [{ queue: [...must], unions: [], must: new Set(), may: new Set(), required: new Set() }];
    reachAll(may, open[0]?.may ?? new Set());
    for (let draft = open.pop(); draft !== undefined && !isSpent(); draft = open.pop()) {
      for (let node = draft.queue.shift(); node !== undefined; node = draft.queue.shift()) {
        steps += 1;
        if (draft.must.has(node)) continue;
        draft.must.add(node);
        for (const name of list(node.required)) if (typeof name === "string") draft.required.add(name);
        draft.queue.push(...schemasOf([walk.chainOf(node)[1], ...list(node.allOf)]));
        draft.unions.push(...unionsOf(walk, node));
      }
      const union = draft.unions.shift();
      if (union === undefined) {
        yield* matchesIn(draft);
      } else if (!union.branches.some((branch) => isSchemaNode(branch) && leads.has(branch))) {
        reachAll(union.branches, draft.may);
        open.push(draft);
      } else {
        const required = union.isTagged ? new Set([...draft.required, "type"]) : draft.required;
        for (const branch of schemasOf(union.branches).reverse()) {
          steps += 1 + draft.must.size + draft.may.size;
          open.push({
            queue: [branch],
            unions: [...draft.unions],
            must: new Set(draft.must),
            may: new Set(draft.may),
            required: new Set(required),
          });
        }
      }
    }
    return undefined;
  };

  const canJudge = (branch: SchemaNode, { kind, required, fixed }: Match): boolean =>
    walk
      .chainOf(branch)
      .every(
        (node) =>
          allows(node, kind) &&
          (kind !== "object" ||
            walk
              .fixedOf(node)
              .every(
                ({ name, values }) =>
                  !required.has(name) || (fixed.get(name)?.some((value) => values.includes(value)) ?? true),
              )),
      );

  const judgesOf = (judges: Position["judges"], match: Match): Map<SchemaNode, string | undefined> => {
    const judging = new Map<SchemaNode, string | undefined>();
    const queue = [...judges];
    const add = (part: unknown, union: string | undefined): void => {
      if (isSchemaNode(part) && leads.has(part) && !judging.has(part)) queue.push([part, union]);
    };
    for (let entry = queue.pop(); entry !== undefined && !isSpent(); entry = queue.pop()) {
      steps += 1;
      const [node, from] = entry;
      if (judging.has(node)) continue;
      const union = match.must.has(node) ? undefined : from;
      judging.set(node, union);
      for (const part of [walk.chainOf(node)[1], ...list(node.allOf)]) add(part, union);
      for (const branch of [...list(node.oneOf), ...list(node.anyOf)]) {
        steps += 1;
        if (isSchemaNode(branch) && leads.has(branch) && canJudge(branch, match))
          add(branch, union ?? places.get(node));
      }
    }
    return judging;
  };

  const compareText = (judging: ReadonlyMap<SchemaNode, string | undefined>, { must, may }: Match): void => {
    if ([...must].some((node) => HTML_MARK.marks(node) || Object.hasOwn(node, "const") || Object.hasOwn(node, "enum")))
      return;
    const named = [...must, ...may];
    const plain =
      named.find((node) => typesOf(node).includes("string")) ?? named.filter((node) => node.type === undefined).at(-1);
    for (const [node, union = "#"] of judging) {
      if (plain !== undefined && HTML_MARK.marks(node) && !found.has(node))
        found.set(node, { union, html: places.get(node) ?? union, plain: places.get(plain) ?? union });
    }
  };

  const seen = new Set<string>();
  const open: Position[] = [];
  const goTo = (
    judging: ReadonlyMap<SchemaNode, string | undefined>,
    { must, may }: Match,
    say: (node: SchemaNode) => unknown[],
  ): void => {
    steps += judging.size + must.size;
    const judges = new Map(
      [...judging].flatMap(([node, union]) =>
        say(node).flatMap((part) => (isSchemaNode(part) && leads.has(part) ? [[part, union] as const] : [])),
      ),
    );
    const said = judges.size === 0 ? [] : [...must].flatMap(say);
    const [musts, mays] = [schemasOf(said), judges.size === 0 ? [] : schemasOf([...may].flatMap(say))];
    if (judges.size === 0 || said.includes(false) || musts.length + mays.length === 0) return;
    const key = [judges.keys(), musts, mays].map(keyOf).join("|");
    if (seen.has(key)) return;
    seen.add(key);
    open.push({ judges, matches: matchesOf(musts, mays) });
  };

  const descend = (judging: ReadonlyMap<SchemaNode, string | undefined>, match: Match): void => {
    const nodes = new Set([...judging.keys(), ...match.must, ...match.may]);
    const names = (keyword: string): Set<string> => new Set([...nodes].flatMap((node) => keysOf(node[keyword])));
    if (match.kind === "object") {
      for (const name of names("properties")) goTo(judging, match, (node) => walk.membersOf(node, name));
      for (const pattern of names("patternProperties"))
        goTo(judging, match, ({ patternProperties: named, additionalProperties }) => [
          isSchemaNode(named) && Object.hasOwn(named, pattern) ? named[pattern] : additionalProperties,
        ]);
      goTo(judging, match, ({ additionalProperties }) => [additionalProperties]);
    } else {
      const first = Math.max(0, ...[...nodes].map(({ prefixItems }) => list(prefixItems).length));
      for (let index = 0; index <= first; index += 1) goTo(judging, match, (node) => [walk.entryOf(node, index)]);
    }
  };

  const compared = new Set<string>();
  if (leads.has(root)) open.push({ judges: new Map([[root, undefined]]), matches: matchesOf([root], []) });
  for (let at = open.at(-1); at !== undefined && !isSpent(); at = open.at(-1)) {
    const { value: match } = at.matches.next();
    if (match === undefined) {
      open.pop();
      continue;
    }
    const judging = judgesOf(at.judges, match);
    if (match.kind === "string") {
      compareText(judging, match);
      continue;
    }
    const key =
      match.kind +
      [judging.keys(), match.must, match.may]
        .map((nodes) => keyOf([...nodes].filter((node) => LEADING_ON.some((name) => Object.hasOwn(node, name)))))
        .join("|");
    if (compared.has(key)) continue;
    compared.add(key);
    descend(judging, match);
  }
  return { found: [...found.values()], isComplete: !isSpent(), steps };
}
