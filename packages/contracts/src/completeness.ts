import { defineContract } from "@michaelthielemann/kestrel/defineContract";

/** The empty required places a value holds. */
export interface Gaps {
  /**
   * JSON Pointers (RFC 6901) from the value down to each empty place, in the order of the value: the entries of a list
   * by index, the members an object holds in the order of `Object.keys`, and after them the members it lacks, sorted by
   * name in code unit order. Nothing else decides the order, so providers with the same rules answer the same list, and
   * two objects whose members stand in a different order may get different ones.
   */
  paths: string[];
  /** How many places are empty, counted also where `paths` names fewer. */
  total: number;
}

/**
 * Looks inside stored values for places that hold nothing: the required ones among them, and the empty texts. A place holds nothing when its object has no own
 * member of that name, or one that is `null`, `""` or `[]`; `false`, `0` and blank text are values. Which places are
 * required, and when, is the provider's knowledge. Whether the field itself may be empty is the content model's, so it
 * is not judged here. A value of the wrong type or shape is no gap; `validate@1` judges that.
 */
export interface Completeness {
  /**
   * Every field this provider looks into, `"<collection>.<field>"`. A field in which no place is required is listed as
   * well and never has a gap.
   */
  targets(): string[];
  /**
   * The empty required places inside `value`, the first `limit` of them by path and all of them in `total`. `limit` is
   * a whole number from 0, and 0 answers the total alone. A `null` or missing value has no gaps. A value larger than
   * the provider looks into, in a field with required places, is one gap with the empty pointer `""`. Throws for a
   * target that is not in {@link Completeness.targets} and for any other `limit`; it never answers "no gaps" for a
   * field it does not know.
   */
  gaps(target: string, value: unknown, limit: number): Gaps;
  /**
   * `value` with every empty text inside it replaced by `null` where the provider knows the place as a text that may be
   * `null`. A choice, a reference and an entry of a kind the provider does not know are no such place, and blank text is
   * a value. `value` itself is not inside it: whether the field may be empty is the content model's, so `""` is
   * answered as it is. What the provider accepted as valid before, it accepts after. Nothing to replace, and a value
   * larger than the provider looks into, answer the same object; `value` itself is never changed. Throws for a target
   * that is not in {@link Completeness.targets}.
   */
  withoutEmptyTexts(target: string, value: unknown): unknown;
}

export const COMPLETENESS = defineContract<Completeness>()("completeness@1", ["targets", "gaps", "withoutEmptyTexts"]);
