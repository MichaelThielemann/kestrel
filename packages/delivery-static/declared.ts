import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { isErr, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { declaredCut, type UnreadField } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

/** What follows the fix of an entry that stands in no output: changing a limit alone writes nothing. */
export const PUBLISH_AGAIN = "then publish it again";

const UNREAD = Symbol("unread");
const NOINDEX = Symbol("noindex");

function unreadFieldsOf(document: ContentDocument): readonly UnreadField[] {
  const unread: unknown = Reflect.get(document, UNREAD);
  return isUnread(unread) ? unread : [];
}

function isUnread(value: unknown): value is readonly UnreadField[] {
  return Array.isArray(value);
}

/** The first field for which an entry read through {@link declaredContent} may stand in no output, `undefined` for every other entry. With `name` only that field counts. */
export function unreadOf(document: ContentDocument, name?: string): UnreadField | undefined {
  return unreadFieldsOf(document).find(({ field }) => name === undefined || field === name);
}

/** Whether the stored value of `field` keeps the page out of the index files, also when the site no longer declares `noindex` in it; `undefined` for an entry without a value there. */
export function isNoindex(document: ContentDocument | undefined, field: string): boolean | undefined {
  if (document === undefined) return undefined;
  if (Reflect.get(document, NOINDEX) === true) return true;
  const value = document[field];
  return value === undefined || value === null ? undefined : isRecord(value) && value.noindex === true;
}

/** What of a site's configuration {@link declaredContent} reads. */
export interface DeclaredOptions {
  /** The block fields per type whose hidden blocks are left out. */
  hiddenIn: (type: string) => readonly string[] | undefined;
  /** The field {@link isNoindex} is asked about. */
  seoField: string;
}

/**
 * `content` as everything this module writes may show it: each read answers the documents without their hidden blocks and
 * then without what the site no longer declares, so that a block stays hidden whose mark is not declared any more. A
 * document with a value too large to be read for that has `null` in its place, and {@link unreadOf} tells it from the
 * others; it stays in the lists, so that one can be paged through.
 */
export function declaredContent(
  content: Content,
  completeness: Completeness | undefined,
  options: DeclaredOptions,
): Content {
  const { seoField } = options;
  const cuts = new Map(Object.keys(content.model().types).map((type) => [type, declaredCut(completeness, type)]));
  const shown = (type: string, stored: ContentDocument): ContentDocument => {
    const visible = omitHiddenBlocksIn(stored, options.hiddenIn(type) ?? []);
    const { document, unread } = cuts.get(type)?.(visible) ?? { document: visible, unread: [] };
    const isKept = isNoindex(stored, seoField) === true && isNoindex(document, seoField) !== true;
    return unread.length === 0 && !isKept
      ? document
      : { ...document, ...(unread.length === 0 ? {} : { [UNREAD]: unread }), ...(isKept ? { [NOINDEX]: true } : {}) };
  };
  return {
    model: () => content.model(),
    validate: (type, data, mode, options) => content.validate(type, data, mode, options),
    async get(type, id, reading) {
      const read = await content.get(type, id, reading);
      return isErr(read) || read.value === null ? read : ok(shown(type, read.value));
    },
    async list(type, filter, reading) {
      const read = await content.list(type, filter, reading);
      return isErr(read)
        ? read
        : ok({ ...read.value, items: read.value.items.map((document) => shown(type, document)) });
    },
    create: (type, data, options) => content.create(type, data, options),
    set: (type, data, options) => content.set(type, data, options),
    update: (type, id, patch, options) => content.update(type, id, patch, options),
    remove: (type, id) => content.remove(type, id),
    removeTranslation: (type, id, locale) => content.removeTranslation(type, id, locale),
  };
}
