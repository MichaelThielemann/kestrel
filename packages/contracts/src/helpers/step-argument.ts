/** A factory step's argument `target?key=value&…`, split into its target and its fixed keys. */
export interface StepArgument {
  /** The part before the first `?`. */
  target: string;
  /** Each key's value as the content and site steps filter on it: `true` and `false` become booleans, a numeric string a number, anything else stays a string. */
  fixed: Record<string, unknown>;
  /** Each key's value as written in the argument, after URL decoding. */
  raw: Record<string, string>;
}

/**
 * Splits a step argument such as `pages?status=published&fallback=true`. A key given twice keeps its
 * last entry, in `fixed` and in `raw` alike, so a check that reads `raw` sees the value a step filters on.
 */
export function parseStepArgument(arg: string): StepArgument {
  const [target, query] = arg.split("?");
  const fixed: Record<string, unknown> = {};
  const raw: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(query ?? "")) {
    fixed[key] =
      value === "true"
        ? true
        : value === "false"
          ? false
          : value !== "" && Number.isFinite(Number(value))
            ? Number(value)
            : value;
    raw[key] = value;
  }
  return { target: target ?? arg, fixed, raw };
}
