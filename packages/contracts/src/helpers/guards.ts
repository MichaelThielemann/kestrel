/** A plain object: not `null`, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural equality of JSON-like values: arrays by position, objects by own enumerable keys, everything else by `===`. It needs no call stack of the depth of the values. Meant for JSON data only: a `Date`, `Map`, `Set` or class instance is compared as a plain record of its own enumerable keys, so two different `Date`s are equal. Two values `isAlike` holds for are equal as well, at any depth. */
export function deepEqual(a: unknown, b: unknown, isAlike?: (a: unknown, b: unknown) => boolean): boolean {
  const open: unknown[] = [a, b];
  while (open.length > 0) {
    const right = open.pop();
    const left = open.pop();
    if (left === right || isAlike?.(left, right) === true) continue;
    if (Array.isArray(left) || Array.isArray(right)) {
      if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
      for (let index = left.length - 1; index >= 0; index -= 1) open.push(left[index], right[index]);
      continue;
    }
    if (!isRecord(left) || !isRecord(right)) return false;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key)) return false;
      open.push(left[key], right[key]);
    }
  }
  return true;
}

/** Whether both values are an empty text or `null`: the same content, since an empty text is stored as `null`. For {@link deepEqual}. */
export function areBothEmptyText(a: unknown, b: unknown): boolean {
  return (a === "" || a === null) && (b === "" || b === null);
}
