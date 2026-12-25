import { isRecord } from "../../packages/core/src/guards.ts";
import type { JsonSchema } from "../../packages/core/src/index.ts";
import { MISSING } from "../../packages/contracts/src/testing/inputFields.ts";

/** One place of an input schema that takes a value of its own: neither an object nor a list whose members the schema describes. */
export interface SchemaField {
  /** From `$` down: `.name` a member, `[]` an entry of a list, `.*` a member of any name, `<name>` one alternative of several. */
  path: string;
  /** Whether the object around it must carry it. An entry of a list and a member of any name are optional. */
  required: boolean;
  /** Whether it is a member with a name of its own, which can be left out. */
  named: boolean;
  schema: JsonSchema;
  types?: readonly string[];
  /** The whole input with `value` in this place and a sample in every other; {@link MISSING} leaves the member out. */
  whole(value: unknown): unknown;
  /** What such an input holds in this place. */
  read(whole: unknown): unknown;
}

export interface SchemaFields {
  fields: SchemaField[];
  /** The paths of the objects that take members the schema does not name. */
  open: string[];
  /** The paths of the objects that take members of any name, whose names no field stands for. */
  named: string[];
}

/** A valid value for the place at `path`. */
export type SampleOf = (path: string, schema: JsonSchema) => unknown;

const SCALARS = ["string", "number", "integer", "boolean"];
const UNREAD = ["allOf", "if", "then", "else", "not", "patternProperties", "prefixItems", "dependentSchemas", "unevaluatedProperties"];

const MEMBERS = ["properties", "required", "additionalProperties", "propertyNames", "items", "maxItems"];
const BRANCHES = ["oneOf", "anyOf"];

function unreadIn(schema: JsonSchema): string | undefined {
  const has = (keyword: string): boolean => Object.hasOwn(schema, keyword);
  const alone = UNREAD.find(has);
  if (alone !== undefined) return `the keyword ${alone}`;
  const branches = BRANCHES.find(has);
  const beside = branches === undefined ? undefined : ["type", "enum", "const", ...MEMBERS, ...BRANCHES].find((keyword) => keyword !== branches && has(keyword));
  if (beside !== undefined) return `${beside} beside ${branches}`;
  const member = branches === undefined && !has("type") ? MEMBERS.find(has) : undefined;
  return member === undefined ? undefined : `${member} without a type`;
}

interface Place {
  path: string;
  refs: readonly string[];
}

interface Alternative extends Place {
  schema: JsonSchema;
}

function schemaAt(value: unknown, path: string): JsonSchema {
  if (!isRecord(value)) throw new Error(`${path}: a schema that is no object cannot be read`);
  return value;
}

function typesOf(schema: JsonSchema): string[] | undefined {
  if (typeof schema.type === "string") return [schema.type];
  return Array.isArray(schema.type) ? schema.type.filter((type): type is string => typeof type === "string") : undefined;
}

function takenTypes(schema: JsonSchema): string[] | undefined {
  const listed: unknown[] | undefined = Array.isArray(schema.enum) ? schema.enum : Object.hasOwn(schema, "const") ? [schema.const] : undefined;
  return typesOf(schema) ?? (listed === undefined ? undefined : [...new Set(listed.map((value) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value)))]);
}

function target(root: JsonSchema, ref: string, path: string): JsonSchema {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) throw new Error(`${path}: the reference ${ref} leaves the schema`);
  return schemaAt(ref.slice(2).split("/").reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), root), path);
}

function isNull(schema: unknown): boolean {
  return isRecord(schema) && (schema.type === "null" || schema.const === null);
}

function branchName(schema: JsonSchema, index: number): string {
  const type = isRecord(schema.properties) ? schema.properties.type : undefined;
  return isRecord(type) && typeof type.const === "string" ? type.const : String(index + 1);
}

function alternatives(root: JsonSchema, node: unknown, place: Place): Alternative[] {
  let schema = schemaAt(node, place.path);
  let refs = place.refs;
  while (typeof schema.$ref === "string") {
    if (refs.includes(schema.$ref)) return [];
    refs = [...refs, schema.$ref];
    schema = target(root, schema.$ref, place.path);
  }
  const unread = unreadIn(schema);
  if (unread !== undefined) throw new Error(`${place.path}: ${unread} is not read, so a field behind it would be missed`);
  const branches = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (branches !== undefined) {
    const own = branches.filter((branch) => !isNull(branch));
    return own.flatMap((branch, index) => {
      const resolved = isRecord(branch) && typeof branch.$ref === "string" ? target(root, branch.$ref, place.path) : schemaAt(branch, place.path);
      return alternatives(root, branch, { path: own.length === 1 ? place.path : `${place.path}<${branchName(resolved, index)}>`, refs });
    });
  }
  const types = typesOf(schema)?.filter((type) => type !== "null");
  if (types === undefined || types.length < 2 || types.every((type) => SCALARS.includes(type))) return [{ schema, path: place.path, refs }];
  const scalars = types.filter((type) => SCALARS.includes(type));
  const shapes = [...(scalars.length > 0 ? [scalars] : []), ...types.filter((type) => !SCALARS.includes(type)).map((type) => [type])];
  return shapes.map((shape, index) => ({ schema: { ...schema, type: shape.length === 1 ? shape[0] : shape }, path: index === 0 ? place.path : `${place.path}<${shape.join("|")}>`, refs }));
}

const membersOf = (schema: JsonSchema): Record<string, unknown> => (isRecord(schema.properties) ? schema.properties : {});
const isObject = (schema: JsonSchema): boolean => schema.type === "object";
const isList = (schema: JsonSchema): boolean => schema.type === "array" && schema.items !== undefined;
const isMap = (schema: JsonSchema): boolean => isRecord(schema.additionalProperties);

function memberName(schema: JsonSchema): string {
  const names = isRecord(schema.propertyNames) ? schema.propertyNames : {};
  return Array.isArray(names.enum) && typeof names.enum[0] === "string" ? names.enum[0] : "key";
}

function sampleFor(root: JsonSchema, node: unknown, place: Place, sampleOf: SampleOf): unknown {
  const first = alternatives(root, node, place)[0];
  if (first === undefined) return MISSING;
  const { schema, path } = first;
  if (isObject(schema)) {
    const members = Object.entries(membersOf(schema)).map(([name, member]): [string, unknown] => [name, sampleFor(root, member, { path: `${path}.${name}`, refs: first.refs }, sampleOf)]);
    if (isMap(schema)) members.push([memberName(schema), sampleFor(root, schema.additionalProperties, { path: `${path}.*`, refs: first.refs }, sampleOf)]);
    return Object.fromEntries(members.filter(([, value]) => value !== MISSING));
  }
  if (isList(schema)) {
    const entry = schema.maxItems === 0 ? MISSING : sampleFor(root, schema.items, { path: `${path}[]`, refs: first.refs }, sampleOf);
    return entry === MISSING ? [] : [entry];
  }
  return sampleOf(path, schema);
}

/**
 * Every field of a JSON Schema, whichever source it comes from. A schema that contains itself is read once, and one that
 * describes members in a way this reader does not follow is an error, since its fields would be missing without a word.
 */
export function schemaFields(root: JsonSchema, sampleOf: SampleOf): SchemaFields {
  const found: SchemaFields = { fields: [], open: [], named: [] };

  const read = (node: unknown, place: Place, at: Pick<SchemaField, "required" | "named" | "whole" | "read">): void => {
    for (const { schema, path, refs } of alternatives(root, node, place)) {
      if (isObject(schema)) {
        if (schema.additionalProperties !== false && !isMap(schema)) found.open.push(path);
        const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
        const samples = sampleFor(root, schema, { path, refs }, sampleOf);
        const around = isRecord(samples) ? samples : {};
        const enter = (name: string, member: unknown, more: { path: string; required: boolean; named: boolean }): void => {
          read(member, { path: more.path, refs }, {
            required: more.required,
            named: more.named,
            whole: (value) => {
              const { [name]: _own, ...rest } = around;
              void _own;
              return at.whole(value === MISSING ? rest : { ...rest, [name]: value });
            },
            read: (whole) => {
              const holder = at.read(whole);
              return isRecord(holder) && Object.hasOwn(holder, name) ? holder[name] : MISSING;
            },
          });
        };
        for (const [name, member] of Object.entries(membersOf(schema))) enter(name, member, { path: `${path}.${name}`, required: required.includes(name), named: true });
        if (isMap(schema)) {
          found.named.push(path);
          enter(memberName(schema), schema.additionalProperties, { path: `${path}.*`, required: false, named: false });
        }
      } else if (isList(schema)) {
        if (schema.maxItems === 0) continue;
        read(schema.items, { path: `${path}[]`, refs }, {
          required: false,
          named: false,
          whole: (value) => at.whole([value]),
          read: (whole) => {
            const holder = at.read(whole);
            const entries: unknown[] = Array.isArray(holder) ? holder : [];
            return entries.length === 0 ? MISSING : entries[0];
          },
        });
      } else {
        const types = takenTypes(schema);
        found.fields.push({ ...at, path, schema, ...(types === undefined ? {} : { types }) });
      }
    }
  };

  read(root, { path: "$", refs: [] }, { required: true, named: false, whole: (value) => value, read: (whole) => whole });
  return found;
}
