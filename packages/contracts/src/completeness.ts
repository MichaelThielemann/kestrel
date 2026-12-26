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
 * What `completeness@1` left of a value: `value` without the undeclared parts, the same object when it has none. Or, for
 * a value larger than the provider looks into, `unread` with what is wrong and what to do, each as the end of a
 * sentence about the value.
 */
export type Declared = { value: unknown } | { unread: { cause: string; fix: string } };

/** A part of a value that the provider does not know as part of its field. */
export interface UndeclaredPart {
  /** The JSON Pointer from the value down to it, `""` for the value itself. */
  path: string;
  /** `type`: a block of a type the site no longer has. `member`: a member the object around it does not know. */
  kind: "type" | "member";
  /** The type of that block, or the name of the member. */
  name: string;
}

/** The undeclared parts of a value, or `unread` as in {@link Declared}. */
export type Undeclared =
  | {
      /** The first of them in the order of the value, as many as were asked for. A part inside another one is not named. */
      places: UndeclaredPart[];
      /** How many there are, counted also where `places` names fewer. */
      total: number;
      /** How many blocks with `hidden: true` stand visible once these parts are deleted, because that mark is one of them. */
      unhidden: number;
    }
  | { unread: { cause: string; fix: string } };

/** A part of a stored entry that a write deletes although its caller may not know of it. */
export interface LostPart {
  /** The JSON Pointer from the entry down to it, such as `/body/0/old`. */
  path: string;
  /** As in {@link UndeclaredPart}, or `value`: the whole value of a field that is too large to tell its parts apart. */
  kind: UndeclaredPart["kind"] | "value";
  /** The type of the block, or the name of the member or the field. */
  name: string;
  /** For `value`: what the provider says about it, as in {@link Declared}. */
  cause?: string;
}

/** What a write deletes of a stored entry because the site no longer declares it. */
export interface UndeclaredLoss {
  /** The first of the parts, a bounded number of them. */
  places: LostPart[];
  /** How many there are, counted also where `places` names fewer. */
  total: number;
  /** How many hidden blocks, or blocks inside one, visitors see after the write, because the mark `hidden` or the block that held them is among these parts. */
  unhidden: number;
}

/**
 * Looks inside stored values for places that hold nothing, the required ones among them and the empty texts, and for
 * parts the site no longer declares. A place holds nothing when its object has no own member of that name, or one that
 * is `null`, `""` or `[]`; `false`, `0` and blank text are values. Which places are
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
  /**
   * `value` without the parts the provider does not know as parts of the field, such as a block of a type the site no
   * longer has or a member that was taken out of a block. They leave as a whole, at every depth, and a `value` that is
   * such a part itself becomes `null`. A block, that is an object with a `type`, that `hidden: true` hides leaves as a
   * whole where the provider does not know that member: without the mark it would come back as a visible one. A value that
   * breaks another rule stays: a choice that is not offered any more, a text over its limit, an empty required place.
   * `value` itself is never changed. A value larger than the provider looks into is answered as `unread`, never as it is,
   * so that a caller that gives it out leaves it away. The answer is for giving out and never for saving, which would
   * delete such a hidden block with everything in it. Throws for a target that is not in {@link Completeness.targets}.
   */
  withoutUndeclared(target: string, value: unknown): Declared;
  /**
   * The parts {@link Completeness.withoutUndeclared} leaves out of `value`, the first `limit` of them and how many there
   * are; a hidden block that it leaves out as a whole is named by its mark `hidden` alone. `limit` is a whole number from
   * 0, and 0 answers the numbers alone. Throws for a target that is not in {@link Completeness.targets} and for any
   * other `limit`.
   */
  undeclared(target: string, value: unknown, limit: number): Undeclared;
}

export const COMPLETENESS = defineContract<Completeness>()("completeness@1", ["targets", "gaps", "withoutEmptyTexts", "withoutUndeclared", "undeclared"]);
