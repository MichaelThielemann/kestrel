const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `identifier` in double quotes for a statement; throws for a name that is not made of letters, digits and underscores. */
export function quote(identifier: string, what: string): string {
  if (!IDENTIFIER.test(identifier))
    throw new Error(
      `persistence/sqlite: invalid ${what} "${identifier}"; a name starts with a letter or an underscore and goes on with letters, digits and underscores`,
    );
  return `"${identifier}"`;
}

/** The name of the index that keeps `field` of `collection` unique. */
export function uniqueIndexName(collection: string, field: string): string {
  return `${collection}_${field}_unique`;
}
