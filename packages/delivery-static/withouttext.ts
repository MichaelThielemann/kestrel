import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { WITHOUT_TEXT_LISTED } from "./constants.ts";
import type { PagesWithoutText } from "./types.ts";

type Page = PagesWithoutText["outputs"][number];

/** By type the pages that llms-full.txt lists without their text. */
export type WithoutText = Map<string, PagesWithoutText>;

/** Counts `page` and names it while there are few of its type. */
export function addWithoutText(pages: WithoutText, { type, docId, locale, path }: Page): void {
  const { total, outputs } = pages.get(type) ?? { total: 0, outputs: [] };
  pages.set(type, {
    total: total + 1,
    outputs: outputs.length < WITHOUT_TEXT_LISTED ? [...outputs, { type, docId, locale, path }] : outputs,
  });
}

/** The number of all pages in `pages`. */
export function countWithoutText(pages: WithoutText): number {
  return [...pages.values()].reduce((sum, { total }) => sum + total, 0);
}

function isPage(value: unknown): value is Page {
  return (
    isRecord(value) && [value.type, value.docId, value.locale, value.path].every((part) => typeof part === "string")
  );
}

/** The pages an outcome recorded as `[...pages]`; none in one that has none. */
export function recordedWithoutText(value: unknown): WithoutText {
  const pages: WithoutText = new Map();
  const entries: unknown[] = Array.isArray(value) ? value : [];
  for (const entry of entries) {
    const [type, listed]: unknown[] = Array.isArray(entry) ? (entry as unknown[]) : [];
    if (
      typeof type === "string" &&
      isRecord(listed) &&
      typeof listed.total === "number" &&
      Array.isArray(listed.outputs)
    )
      pages.set(type, { total: listed.total, outputs: listed.outputs.filter(isPage) });
  }
  return pages;
}
