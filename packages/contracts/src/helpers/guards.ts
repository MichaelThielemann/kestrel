/** A plain object: not `null`, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural equality of JSON-like values: arrays by position, objects by own enumerable keys, everything else by `===`. Meant for JSON data only: a `Date`, `Map`, `Set` or class instance is compared as a plain record of its own enumerable keys, so two different `Date`s are equal. Two values `isAlike` holds for are equal as well, at any depth. */
export function deepEqual(a: unknown, b: unknown, isAlike?: (a: unknown, b: unknown) => boolean): boolean {
  if (a === b || isAlike?.(a, b) === true) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i], isAlike));
  }
  if (isRecord(a) && isRecord(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k], isAlike));
  }
  return false;
}

/** Whether both values are an empty text or `null`: the same content, since an empty text is stored as `null`. For {@link deepEqual}. */
export function areBothEmptyText(a: unknown, b: unknown): boolean {
  return (a === "" || a === null) && (b === "" || b === null);
}
