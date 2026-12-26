/** Which fields of the entries a run handles it must leave as they are and name in no answer. */
export interface KeptFields {
  /**
   * The names of the fields the run may change. Every other field of the entry keeps the value it has, and no answer of
   * the run names it. The list says what may change, not what may not, so that a field its writer does not know of is kept.
   */
  except: readonly string[];
  /**
   * Set by a step that put a whole stored record into the payload, such as an entry of the trash: the record is written
   * as it is, with the fields the run may not change. What an answer may name stays the same.
   */
  whole?: true;
}

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /**
       * The fields this run must leave as they are and name in no answer, set by a step in front of the one that handles
       * the entry; absent when the run may see and change every field. Every step that writes an entry, or answers what
       * it holds in a form of its own, honours it with the functions of `helpers/kept-fields`.
       */
      keptFields?: KeptFields;
    }
  }
}
