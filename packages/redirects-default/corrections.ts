import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { pointerTo, type CorrectedAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctRedirectAddress } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { RedirectRuleError } from "./rules.ts";

const PARTS = [
  ["from", "From"],
  ["to", "To"],
] as const;
const SLASHES_ONLY = /^[\s/]+$/;

/** The rules as they are stored, each `from` and `to` in the form it is applied in, and what changed, with paths from `field` on. Anything that is no list of rows is left to the check behind. */
export function correctedRules(rules: unknown, field: string): { rules: unknown; corrections: CorrectedAt[] } {
  if (!Array.isArray(rules)) return { rules, corrections: [] };
  const corrections: CorrectedAt[] = [];
  const rows = rules.map((row: unknown, i) => {
    if (!isRecord(row)) return row;
    const corrected = { ...row };
    for (const [part] of PARTS) {
      const sent = row[part];
      if (typeof sent !== "string") continue;
      const found = correctRedirectAddress(sent, part);
      if (found.changes.length === 0) continue;
      corrected[part] = found.value;
      corrections.push({ path: pointerTo(field, i, part), ...found });
    }
    return corrected;
  });
  return { rules: rows, corrections };
}

/** Throws at the first `from` or `to` of slashes and white space only, unless it is `/`: a correction would make the home page of it. */
export function refuseOnlySlashes(rules: unknown): void {
  if (!Array.isArray(rules)) return;
  rules.forEach((row: unknown, i) => {
    if (!isRecord(row)) return;
    for (const [part, name] of PARTS) {
      const address = row[part];
      if (typeof address !== "string" || address === "/" || !SLASHES_ONLY.test(address)) continue;
      throw new RedirectRuleError(
        `"${name}" consists of slashes and white space only, so it names no page; write / for the home page, or the address of another page`,
        { field: part, reason: "only-slashes" },
      ).atRow(i + 1);
    }
  });
}

/** The rules as {@link correctedRules} gives them, except that a `from` or `to` the row at the same place of `stored` holds exactly as sent stays as sent. */
export function correctedUnlessStored(rules: unknown, stored: unknown): unknown {
  const corrected = correctedRules(rules, "").rules;
  if (!Array.isArray(rules) || !Array.isArray(corrected) || !Array.isArray(stored)) return corrected;
  return corrected.map((row: unknown, i) => {
    const sent: unknown = rules[i];
    const held: unknown = stored[i];
    if (!isRecord(row) || !isRecord(sent) || !isRecord(held)) return row;
    return {
      ...row,
      ...Object.fromEntries(
        PARTS.flatMap(([part]) => (part in sent && sent[part] === held[part] ? [[part, sent[part]]] : [])),
      ),
    };
  });
}
