import { isSchemaNode, type SchemaNode } from "../helpers/json-schema.ts";
import type { Judge, SchemaWalk } from "../helpers/schema-walk.ts";

/** What one node of a schema says, its chain of `$ref`s included. */
export interface Shape {
  own: Judge;
  members: readonly SchemaNode[];
  unions: ReadonlyArray<readonly unknown[]>;
  tag: unknown;
}

/** What {@link stringMapper} takes from the walk of one schema. */
export interface WalkParts {
  root: SchemaNode;
  distinct(schemas: readonly unknown[]): unknown[];
  visitAll<T extends object>(start: readonly T[], next: (item: T) => readonly T[]): void;
  shapeOf(schema: SchemaNode): Shape;
  fixedOf(node: SchemaNode): ReadonlyArray<{ name: string; values: readonly unknown[] }>;
  judgesOf(schemas: readonly unknown[], value: unknown, isStored: boolean): readonly Judge[];
  mayBeNull(schemas: readonly unknown[]): boolean;
  membersOf(node: SchemaNode, key: string): unknown[];
  restOf(judge: Judge, key: string): unknown[];
  entryOf(node: SchemaNode, index: number): unknown;
  readersBelow(
    judges: readonly SchemaNode[],
    around: () => readonly SchemaNode[],
  ): (key: string | number) => () => readonly SchemaNode[];
}

const NO_READERS: () => readonly SchemaNode[] = () => [];

interface Place {
  schemas: readonly unknown[];
  isStored: boolean;
  deciding: ReadonlyArray<readonly [name: string, values: readonly unknown[]]>;
  judged: Map<string, Judged>;
  nullable?: boolean;
}

interface Judged {
  judges: readonly Judge[];
  nodes: readonly SchemaNode[];
  tuple: number;
  named: ReadonlySet<string>;
  hasPatterns: boolean;
  entries: Map<number, Place>;
  members: Map<string | null, Place>;
}

const MEMBER_LIMIT = 1000;
const KIND_LIMIT = 1000;

/**
 * The `mapStrings` of a walk. What judges a place of a value is decided once for each kind of value met there, so the
 * walk allocates nothing for a value that no string is asked about.
 * A place keeps what it decided for a bounded number of kinds; any further kind is decided anew for each of its values.
 */
export function stringMapper(walk: WalkParts): SchemaWalk["mapStrings"] {
  const identities = new Map<unknown, number>();
  const places = new Map<string, Place>();

  const decidingFor = (start: readonly SchemaNode[]): Place["deciding"] => {
    const deciding = new Map<string, unknown[]>();
    const add = (name: string, values: readonly unknown[]): void =>
      void deciding.set(name, [...new Set([...(deciding.get(name) ?? []), ...values])]);
    const reached = new Set<SchemaNode>();
    walk.visitAll(start, (schema) => {
      if (reached.has(schema)) return [];
      reached.add(schema);
      const { own, members, unions } = walk.shapeOf(schema);
      for (const { name, values } of own.flatMap((node) => walk.fixedOf(node))) add(name, values);
      const branches = unions.flat().filter(isSchemaNode);
      if (branches.length > 0)
        add(
          "type",
          branches.map((branch) => walk.shapeOf(branch).tag),
        );
      return [...members, ...branches];
    });
    return [...deciding];
  };

  const placeOf = (schemas: readonly unknown[], isStored: boolean): Place => {
    const identity = (schema: unknown): number => {
      const known = identities.get(schema) ?? identities.size;
      identities.set(schema, known);
      return known;
    };
    const key = `${isStored}:${schemas.flatMap((schema) => (isSchemaNode(schema) || schema === false ? [identity(schema)] : [])).join()}`;
    const known = places.get(key);
    if (known !== undefined) return known;
    const place: Place = {
      schemas,
      isStored,
      deciding: decidingFor(walk.distinct(schemas).filter(isSchemaNode)),
      judged: new Map(),
    };
    places.set(key, place);
    return place;
  };

  const classOf = (deciding: Place["deciding"], value: unknown): string => {
    if (typeof value === "string") return "s";
    if (!isSchemaNode(value)) return "a";
    let found = "o";
    for (const [name, values] of deciding)
      found += Object.hasOwn(value, name) ? `,${values.indexOf(value[name])}` : ",";
    return found;
  };

  const judgedAt = (place: Place, value: unknown): Judged => {
    const kind = classOf(place.deciding, value);
    const known = place.judged.get(kind);
    if (known !== undefined) return known;
    const judges = walk.judgesOf(place.schemas, value, place.isStored);
    const nodes = [...new Set(judges.flat())];
    const judged: Judged = {
      judges,
      nodes,
      tuple: Math.max(0, ...nodes.map((node) => (Array.isArray(node.prefixItems) ? node.prefixItems.length : 0))),
      named: new Set(nodes.flatMap((node) => (isSchemaNode(node.properties) ? Object.keys(node.properties) : []))),
      hasPatterns: nodes.some((node) => isSchemaNode(node.patternProperties)),
      entries: new Map(),
      members: new Map(),
    };
    if (place.judged.size < KIND_LIMIT) place.judged.set(kind, judged);
    return judged;
  };

  const entryPlace = ({ isStored }: Place, judged: Judged, index: number): Place => {
    const at = Math.min(index, judged.tuple);
    let place = judged.entries.get(at);
    if (place === undefined) {
      place = placeOf(
        [
          ...judged.nodes.map((node) => walk.entryOf(node, at)),
          ...(isStored ? judged.nodes.map((node) => node.items) : []),
        ],
        isStored,
      );
      judged.entries.set(at, place);
    }
    return place;
  };

  const memberPlace = ({ isStored }: Place, judged: Judged, key: string): Place => {
    const at = judged.named.has(key) || judged.hasPatterns ? key : null;
    const known = judged.members.get(at);
    if (known !== undefined) return known;
    const place = placeOf(
      [
        ...judged.nodes.flatMap((node) => walk.membersOf(node, key)),
        ...(isStored ? judged.judges.flatMap((judge) => walk.restOf(judge, key)) : []),
      ],
      isStored,
    );
    if (at === null || judged.named.has(at) || judged.members.size < MEMBER_LIMIT) judged.members.set(at, place);
    return place;
  };

  return (whole, visit, isStored = false, wants) => {
    const nodes: (readonly SchemaNode[])[] = [];
    const path: (string | number)[] = [];
    const below: (ReturnType<WalkParts["readersBelow"]> | undefined)[] = [];
    const readersAt = (depth: number): (() => readonly SchemaNode[]) => {
      const key = path[depth - 1];
      if (key === undefined) return NO_READERS;
      const of = (below[depth - 1] ??= walk.readersBelow(nodes[depth - 1] ?? [], readersAt(depth - 1)));
      return of(key);
    };
    const inside = (place: Place, key: string | number, value: unknown): unknown => {
      if (typeof value !== "string" && (typeof value !== "object" || value === null)) return value;
      path.push(key);
      const mapped = map(place, value);
      path.pop();
      return mapped;
    };
    const map = (place: Place, value: unknown): unknown => {
      if (typeof value !== "string" && (typeof value !== "object" || value === null)) return value;
      const judged = judgedAt(place, value);
      const { judges } = judged;
      if (judges.length === 0) return value;
      if (typeof value === "string") {
        if (wants !== undefined && !wants(judges)) return value;
        return visit(
          value,
          judges,
          [...path],
          () => (place.nullable ??= walk.mayBeNull(place.schemas)),
          readersAt(path.length),
        );
      }
      const depth = path.length;
      nodes[depth] = judged.nodes;
      below[depth] = undefined;
      if (Array.isArray(value)) {
        let copy: unknown[] | undefined;
        for (let index = 0; index < value.length; index++) {
          const entry: unknown = value[index];
          const mapped = inside(entryPlace(place, judged, index), index, entry);
          if (mapped !== entry) {
            copy ??= value.slice();
            copy[index] = mapped;
          }
        }
        return copy ?? value;
      }
      let changed: Map<string, unknown> | undefined;
      for (const key of Object.keys(value)) {
        const member: unknown = Reflect.get(value, key);
        const mapped = inside(memberPlace(place, judged, key), key, member);
        if (mapped !== member) (changed ??= new Map()).set(key, mapped);
      }
      return changed === undefined
        ? value
        : Object.fromEntries(
            Object.entries(value).map(([key, member]: [string, unknown]) => [
              key,
              changed?.has(key) === true ? changed.get(key) : member,
            ]),
          );
    };
    return map(placeOf([walk.root], isStored), whole);
  };
}
