/** Rises only when an existing member changes its meaning or goes; a reader ignores members it does not know and treats another version as no file. */
export const DATA_FORMAT_VERSION = 1;

/** The directory of the data files under the export prefix; it is also the first segment of their public path. */
export const DATA_DIRECTORY = "_data/";

export type DataValue = string | number | boolean | null | DataValue[] | { [member: string]: DataValue };

/** That an AI suggested a text of a file: `ai` when it was taken over unchanged, `mixed` when a person changed it afterwards. */
export type DataTextOrigin = { kind: "ai" | "mixed" };

/** One rendered size of a picture. Until it is rendered its `path` answers the original, or the previous render. */
export type DataMediaVariant = {
  size: string;
  /** In pixels, at least 1, as `height`. */
  width: number;
  height: number;
  format: string;
  /** From the root of the site; it may carry a query. */
  path: string;
  /** The part of the displayed original it shows, in pixels; `null` for all of it, for a cut around the centre and before the first render. */
  crop: { left: number; top: number; width: number; height: number } | null;
};

/** A file of the media library as an entry shows it; the member is `null` when the entry names none or one the public may not see. */
export type DataMedia = {
  id: string;
  /** From the root of the site. */
  path: string;
  filename: string;
  contentType: string;
  /** In bytes. */
  size: number;
  /** The width of the stored original in pixels, before its orientation is applied; `null` for a file without one. */
  width: number | null;
  height: number | null;
  /** The texts in the language of the data file; `null` when there is none in it, also with `fallback`. */
  alt: string | null;
  title: string | null;
  description: string | null;
  /** Who made the file, for its label: a person, an AI, or both; `unknown` when nobody recorded it. */
  provenance: { origin: "human" | "ai" | "mixed" | "unknown" };
  /** The part an AI had in each text; `null` for a text without a recorded origin. */
  textOrigin: { alt: DataTextOrigin | null; title: DataTextOrigin | null; description: DataTextOrigin | null };
  /** The area to keep in view, in fractions of the displayed original. */
  focus: { x: number; y: number; w: number; h: number } | null;
  /** The dimensions of the original as it is displayed; `null` when they are not known and for a file without variants. */
  framing: { width: number | null; height: number | null };
  /** Empty for a file without rendered sizes and for a picture that cannot be read. */
  variants: DataMediaVariant[];
};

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
