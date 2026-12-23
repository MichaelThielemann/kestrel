/** Rises only when an existing member changes its meaning or goes; a reader ignores members it does not know and treats another version as no file. */
export const DATA_FORMAT_VERSION = 1;

/** The directory of the data files under the export prefix; it is also the first segment of their public path. */
export const DATA_DIRECTORY = "_data/";

export type DataValue = string | number | boolean | null | DataValue[] | { [member: string]: DataValue };

/** One entry of a collection, with the members its configuration names. */
export interface DataItem {
  id: string;
  /** The path its page is delivered at; present for a collection whose entries have pages. */
  _path?: string;
  /** The members filled from the default language because their own was empty, each with that language; present only with `fallback` and only when there are any. */
  _lang?: { [field: string]: string };
  [field: string]: DataValue;
}

/** One data file: all entries of a collection in one language, or one part of them. */
export interface DataFile<Item extends DataItem = DataItem> {
  version: typeof DATA_FORMAT_VERSION;
  collection: string;
  /** `und` on a site without languages. */
  locale: string;
  /** The number of entries over all parts. */
  total: number;
  /** The number of parts, 1 unless the collection is split. */
  files: number;
  /** The same in every part of one export. A reader that meets two revisions while it loads the parts starts over once. */
  revision: string;
  items: Item[];
}

/** The file name of a part, counted from 1: `de.json`, then `de.2.json`. `""` is a site without languages. */
export function dataFileName(locale: string, part = 1): string {
  return `${locale === "" ? "und" : locale}${part === 1 ? "" : `.${part}`}.json`;
}

/** The public path of a part from the root of the site: `/_data/team/de.json`. */
export function dataFilePath(collection: string, locale: string, part = 1): string {
  return `/${DATA_DIRECTORY}${collection}/${dataFileName(locale, part)}`;
}
