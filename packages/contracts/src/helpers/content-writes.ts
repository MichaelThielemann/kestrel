import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";

/**
 * Whether a step of a `content@1` provider stores a document, judged from its `describe()`: it writes `result` and
 * declares either an `input` schema (the document it stores) or a `409` error (a write that can be refused as stale
 * or taken). Reads, validation and deletes match neither marker. A provider's write steps follow this convention so
 * that a module can find every write of a type in a booted manifest.
 */
export function isContentWrite(description: Pick<StepDescription, "writes" | "input" | "errors">): boolean {
  if (!description.writes.includes("result")) return false;
  return description.input !== undefined || Object.hasOwn(description.errors ?? {}, 409);
}
