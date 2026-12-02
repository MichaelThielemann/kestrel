import type { Edit } from "./report.ts";

export interface ApplyResult {
  text: string;
  applied: Edit[];
  conflicted: Edit[];
}

/**
 * Splices non-overlapping edits into `source`, in one pass, from the end of the file backwards.
 * Two independent rules can both target the same construct — one replacing a value inside it, the
 * other replacing or deleting the whole thing — so an edit that fully contains every
 * already-accepted edit it overlaps takes their place instead of being dropped by them. An edit
 * that only partly overlaps an accepted one is a real conflict; any other overlap drops the
 * later-processed edit.
 */
export function applyEdits(source: string, edits: readonly Edit[]): ApplyResult {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  const accepted: Edit[] = [];
  const conflicted: Edit[] = [];
  for (const edit of sorted) {
    let firstOverlap = accepted.length;
    while (firstOverlap > 0 && accepted[firstOverlap - 1]!.start < edit.end) firstOverlap -= 1;
    const overlapping = accepted.slice(firstOverlap);
    if (overlapping.some((other) => other.end > edit.end)) {
      conflicted.push(edit);
      continue;
    }
    accepted.length = firstOverlap;
    conflicted.push(...overlapping);
    accepted.push(edit);
  }
  let text = source;
  for (const edit of accepted) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
  return { text, applied: [...accepted].reverse(), conflicted };
}
