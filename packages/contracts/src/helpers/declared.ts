import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Completeness } from "../completeness.ts";

/** The step that leaves out of a result what the site no longer declares, without its argument. */
export const DROP_UNDECLARED_STEP = "content.dropUndeclared";

/**
 * The query parameter by which the request of a save agrees that it deletes parts of the stored entry that the site no
 * longer declares: their number, as the refusal of `content.update` and `content.set` names it.
 */
export const DROP_UNDECLARED = "dropUndeclared";

/** `details.reason` of the refusal of a write that would delete such parts without {@link DROP_UNDECLARED}. */
export const UNDECLARED = "undeclared";

/** `reason` of an entry that is given out nowhere because {@link declaredCut} could not read one of its fields. */
export const VALUE_TOO_LARGE = "value-too-large";

/** A field whose declared parts `completeness@1` cannot tell from the others, with what it says about the value and what to do. */
export interface UnreadField {
  field: string;
  cause: string;
  fix: string;
}

/** What {@link declaredCut} left of a document. */
export interface CutDocument<D> {
  /** The document without its undeclared parts, the same object when it has none. A field that could not be read holds `null` in it. */
  document: D;
  /** The fields that could not be read; a document with one must not be given out as if it were whole. */
  unread: readonly UnreadField[];
}

/**
 * What a reader outside the editor may see of a document of `type`: every field `completeness` looks into without the
 * parts the site no longer declares, see `Completeness.withoutUndeclared`. Without a provider, and in a field it does not
 * look into, everything is declared.
 */
export function declaredCut(completeness: Completeness | undefined, type: string): <D extends Readonly<Record<string, unknown>>>(document: D) => CutDocument<D> {
  const fields = (completeness?.targets() ?? []).flatMap((target) => (target.startsWith(`${type}.`) ? [target.slice(type.length + 1)] : []));
  return (document) => {
    const changed: Record<string, unknown> = {};
    const unread: UnreadField[] = [];
    for (const field of fields) {
      const value = document[field];
      if (completeness === undefined || value === undefined || value === null) continue;
      const declared = completeness.withoutUndeclared(`${type}.${field}`, value);
      if ("unread" in declared) {
        unread.push({ field, ...declared.unread });
        changed[field] = null;
      } else if (declared.value !== value) changed[field] = declared.value;
    }
    return { document: Object.keys(changed).length === 0 ? document : { ...document, ...changed }, unread };
  };
}

/** Which entry an {@link UnreadField} belongs to. */
export interface EntryRef {
  type: string;
  id?: string;
  locale?: string;
}

/** What is wrong with an entry that cannot be given out, and what to do, in one sentence. `afterwards` is a step that has to follow the fix. */
export function unreadSentence({ type, id }: EntryRef, { field, cause, fix }: UnreadField, afterwards?: string): string {
  return `${type}${id === undefined ? "" : `/${id}`} is not given out because of its field "${field}": ${cause}; ${fix}${afterwards === undefined ? "" : `, ${afterwards}`}`;
}

const REMEMBERED = 1000;

/**
 * Logs with {@link unreadSentence} that an entry is missing where visitors would see it. A state of an entry is logged
 * once in a process, not at each read; after a thousand entries what was logged is forgotten. `where` is the module
 * that leaves the entry out, `afterwards` a step that has to follow the fix there.
 */
export function unreadReport(logger: Logger, where: string, afterwards?: string): (entry: EntryRef, unread: UnreadField, updatedAt: unknown) => void {
  const logged = new Map<string, unknown>();
  return (entry, unread, updatedAt) => {
    const key = JSON.stringify([entry.type, entry.id, entry.locale]);
    if (logged.has(key) && logged.get(key) === updatedAt) return;
    if (logged.size >= REMEMBERED) logged.clear();
    logged.set(key, updatedAt);
    logger.error(`${where}: ${unreadSentence(entry, unread, afterwards)}`, { reason: VALUE_TOO_LARGE, ...entry, field: unread.field });
  };
}
