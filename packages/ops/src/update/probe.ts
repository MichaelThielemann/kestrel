import type { ReadyProbe } from "./target.ts";

/** Whether an instance runs whose readiness check cannot be made from this machine: it answered with neither 200 nor a 5xx, or the request ended without an answer. */
export const notCheckedFromHere = (probe: ReadyProbe): probe is Extract<ReadyProbe, { outcome: "unverifiable" }> =>
  probe.outcome === "unverifiable" && (probe.status !== null || probe.unanswered === true);
