import type { FieldDefinition, FieldType, IndexDeclaration, Schema } from "../persistence2.ts";

export function fieldDefinition(value: FieldType | FieldDefinition): FieldDefinition {
  return typeof value === "string" ? { type: value } : value;
}

/**
 * The index declarations of an `ensureCollection` call, checked and without duplicates, in declaration order; `null`
 * when the call passes none (it then leaves every index alone). Throws a wiring error, prefixed with `owner`, for an
 * empty list, `id`, a field that is not in `schema` or a field named twice within one list.
 */
export function checkedIndexes(owner: string, collection: string, schema: Schema, indexes: readonly IndexDeclaration[] | undefined): string[][] | null {
  if (indexes === undefined) return null;
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const declaration of indexes) {
    if (declaration.length === 0) throw new Error(`${owner}: an index of collection "${collection}" names no field`);
    for (const field of declaration) {
      if (field === "id") throw new Error(`${owner}: "id" is indexed already; collection "${collection}" must not declare an index on it`);
      if (!Object.hasOwn(schema, field)) throw new Error(`${owner}: index field "${field}" is not in the schema of collection "${collection}"`);
    }
    if (new Set(declaration).size !== declaration.length) throw new Error(`${owner}: an index of collection "${collection}" names a field twice (${declaration.join(", ")})`);
    const key = JSON.stringify(declaration);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([...declaration]);
  }
  return out;
}

/**
 * The retired fields of an `ensureCollection` call as a set. Throws a wiring error, prefixed with `owner`, for a name that
 * is also in `schema`.
 */
export function checkedRetiredFields(owner: string, collection: string, schema: Schema, retired: readonly string[] | undefined): ReadonlySet<string> {
  const names = new Set(retired ?? []);
  for (const field of names) {
    if (Object.hasOwn(schema, field)) throw new Error(`${owner}: field "${field}" of collection "${collection}" is retired and declared in the schema at once`);
  }
  return names;
}
