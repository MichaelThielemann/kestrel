import { INTERNAL_REF, type InternalRef } from "../links.ts";
import { isRecord } from "./guards.ts";
import { visitValues } from "./json-depth.ts";

/** Every `kestrel:<type>:<id>` string and `{ type: "internal", collection, id }` object anywhere in `whole`, deduped. */
export function collectInternalRefs(whole: unknown): InternalRef[] {
  const keys = new Set<string>();
  visitValues(whole, (value) => {
    if (typeof value === "string") for (const m of value.matchAll(INTERNAL_REF)) keys.add(`${m[1]}:${m[2]}`);
    else if (
      isRecord(value) &&
      value.type === "internal" &&
      typeof value.collection === "string" &&
      typeof value.id === "string"
    )
      keys.add(`${value.collection}:${value.id}`);
    return true;
  });
  return [...keys].map((key) => {
    const at = key.indexOf(":");
    return { type: key.slice(0, at), id: key.slice(at + 1) };
  });
}
