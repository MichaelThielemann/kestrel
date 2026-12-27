import { STATUS_OF } from "@michaelthielemann/kestrel/errors";
import { customFailure, err, ok, type Result } from "../errors.ts";
import type {
  FieldDefinition,
  FieldType,
  IndexDeclaration,
  PersistenceError,
  Schema,
  StoredValue,
} from "../persistence2.ts";
import { unstorableCharactersIn } from "./text-characters.ts";

export function fieldDefinition(value: FieldType | FieldDefinition): FieldDefinition {
  return typeof value === "string" ? { type: value } : value;
}

/**
 * The index declarations of an `ensureCollection` call, checked and without duplicates, in declaration order; `null`
 * when the call passes none (it then leaves every index alone). Throws a wiring error, prefixed with `owner`, for an
 * empty list, `id`, a field that is not in `schema` or a field named twice within one list.
 */
export function checkedIndexes(
  owner: string,
  collection: string,
  schema: Schema,
  indexes: readonly IndexDeclaration[] | undefined,
): string[][] | null {
  if (indexes === undefined) return null;
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const declaration of indexes) {
    if (declaration.length === 0) throw new Error(`${owner}: an index of collection "${collection}" names no field`);
    for (const field of declaration) {
      if (field === "id")
        throw new Error(
          `${owner}: "id" is indexed already; collection "${collection}" must not declare an index on it`,
        );
      if (!Object.hasOwn(schema, field))
        throw new Error(`${owner}: index field "${field}" is not in the schema of collection "${collection}"`);
    }
    if (new Set(declaration).size !== declaration.length)
      throw new Error(
        `${owner}: an index of collection "${collection}" names a field twice (${declaration.join(", ")})`,
      );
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
export function checkedRetiredFields(
  owner: string,
  collection: string,
  schema: Schema,
  retired: readonly string[] | undefined,
): ReadonlySet<string> {
  const names = new Set(retired ?? []);
  for (const field of names) {
    if (Object.hasOwn(schema, field))
      throw new Error(
        `${owner}: field "${field}" of collection "${collection}" is retired and declared in the schema at once`,
      );
  }
  return names;
}

/**
 * What a provider asks before it writes the `values` of a `writeUndeclared` call: throws a wiring error, prefixed with
 * `owner`, for a name that is not in `held`, the fields the collection stores outside its schema, and answers the refusal of
 * {@link unstorableText} for a text the store cannot give back.
 */
export function checkedUndeclared(
  owner: string,
  collection: string,
  held: ReadonlySet<string>,
  values: Readonly<Record<string, StoredValue | null>>,
): Result<void, PersistenceError> {
  for (const field of Object.keys(values))
    if (!held.has(field))
      throw new Error(`${owner}: "${field}" is no field collection "${collection}" stores outside its schema`);
  const refused = unstorableText(owner, collection, Object.fromEntries([...held].map((field) => [field, "string"])), [
    values,
  ]);
  return refused === null ? ok() : err(refused);
}

/** The `details.reason` of a write refused for a text the store cannot give back as it was written. */
export const TEXT_NOT_STORABLE = "text-not-storable";

/**
 * The refusal of a write whose `documents` or patches hold U+0000 or a surrogate without its partner in the id or in a
 * field that `schema` declares as `string`; `null` when none does. A `json` field holds both. For a provider whose text
 * columns change such a text; it asks with every document of the call before it writes the first. The refusal is a
 * `TRANSIENT` that is not `retryable`; `details` name the collection, the field, the character and its position.
 */
export function unstorableText(
  owner: string,
  collection: string,
  schema: Schema,
  documents: readonly Readonly<Record<string, unknown>>[],
): PersistenceError | null {
  for (const [field, value] of documents.flatMap((document) => Object.entries(document))) {
    if (
      typeof value !== "string" ||
      (field !== "id" && (!Object.hasOwn(schema, field) || fieldDefinition(schema[field] ?? "json").type !== "string"))
    )
      continue;
    const [found] = unstorableCharactersIn(value);
    if (found === undefined) continue;
    return customFailure(
      "TRANSIENT",
      STATUS_OF.TRANSIENT,
      `${owner}: "${collection}.${field}" was not written, because a text column does not give ${found.character} at position ${found.position} back as it was stored`,
      {
        details: { reason: TEXT_NOT_STORABLE, collection, field, ...found },
        hint: "remove the character before the write with withoutUnstorableCharacters() of @michaelthielemann/kestrel-contracts/helpers/text-characters, or refuse the text",
      },
    );
  }
  return null;
}
