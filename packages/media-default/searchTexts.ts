import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";

function nameMatches(filename: unknown, query: string): boolean {
  return String(filename).toLowerCase().includes(query.toLowerCase());
}

/** The fields of an item whose texts `texts` searches, one value per stored language. */
export const SEARCHED_TEXT_FIELDS = ["alt", "title", "description"] as const;

function textMatches(row: Document, query: string): boolean {
  const needle = query.toLowerCase();
  return SEARCHED_TEXT_FIELDS.some((field) => {
    const texts = row[field];
    return (
      typeof texts === "object" &&
      texts !== null &&
      Object.values(texts).some((text) => typeof text === "string" && text.toLowerCase().includes(needle))
    );
  });
}

/** Whether `row` matches `query` by its filename and, with `texts`, by its alt text, title or description in any stored language; case is ignored. */
export function searchMatches(row: Document, query: string, texts: boolean): boolean {
  return nameMatches(row.filename, query) || (texts && textMatches(row, query));
}
