import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import type { FilterSpec } from "./list-filter.ts";

export function assertNoFallbackWithFilter(
  fallbackFlag: unknown,
  filter: Record<string, unknown>,
  requestFilter?: FilterSpec,
): void {
  if (fallbackFlag === true && (Object.keys(filter).length > 0 || requestFilter !== undefined)) {
    throw new KestrelBootError(
      "content/default",
      "a fixed filter together with fallback=true is refused; fallback fills a field from any default locale, whatever its status, so a filtered read must not use it — resolve the page through site.resolve instead",
      "step-argument",
    );
  }
}

export function emptyDocument(model: ContentModel, type: string, fallback?: boolean): Record<string, unknown> {
  const doc: Record<string, unknown> = Object.fromEntries(
    Object.keys(model.types[type]?.fields ?? {}).map((f) => [f, null]),
  );
  if (fallback) doc._locales = {};
  if (model.locales && model.locales.length > 0)
    doc._translations = Object.fromEntries(model.locales.map((l) => [l, false]));
  return doc;
}
