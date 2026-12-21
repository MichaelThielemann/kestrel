import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";

/** The modes `transfer.check` takes. */
export const MODES = ["migration", "import"];
/** The conflict modes `transfer.confirm` takes. */
export const CONFLICT_MODES = ["skip", "overwrite", "stop"];

const REFUSAL: JsonSchema = {
  type: ["object", "null"],
  properties: { reason: { type: "string" }, message: { type: "string" }, member: { type: "string" }, line: { type: "integer" }, limit: { type: "string" } },
  required: ["reason", "message"],
};

const SUMMARY: JsonSchema = { type: ["object", "null"], additionalProperties: { type: "object", additionalProperties: { type: "integer" } } };

const OVERWRITE_COUNTS: JsonSchema = {
  type: "object",
  properties: { neither: { type: "integer" }, includeBroken: { type: "integer" }, removeHiddenBlocks: { type: "integer" }, both: { type: "integer" } },
  required: ["neither", "includeBroken", "removeHiddenBlocks", "both"],
};

const OVERWRITE_SUMMARY: JsonSchema = {
  type: ["object", "null"],
  description: "After the check pass of an import: how many entries an import with conflictMode overwrite writes over stored ones, under each choice of includeBroken and removeHiddenBlocks (neither, includeBroken alone, removeHiddenBlocks alone, both), in total and per area of summary",
  properties: { total: OVERWRITE_COUNTS, areas: { type: "object", additionalProperties: OVERWRITE_COUNTS } },
  required: ["total", "areas"],
};

const OVERWRITE_PLAN: JsonSchema = {
  type: ["object", "null"],
  description: "After the check pass of an import: what an import with conflictMode overwrite does with the entry. With every option of requires on, action replace writes over the stored entry, write writes one not stored yet, unchanged and skip (with reason) leave it alone; without one of requires it is skipped instead",
  properties: {
    action: { type: "string", enum: ["replace", "write", "unchanged", "skip"] },
    reason: { type: ["string", "null"] },
    requires: { type: "array", items: { type: "string", enum: ["includeBroken", "removeHiddenBlocks"] } },
  },
  required: ["action", "reason", "requires"],
};

/** A transfer job as the steps answer it. */
export const JOB: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["import", "export"] },
    phase: { type: "string", enum: ["uploading", "uploaded", "staging", "staged", "failed", "checking", "checked", "importing", "relinking", "exporting", "packing", "finished", "cancelled"] },
    size: { type: "integer" },
    received: { type: "integer" },
    parts: { type: "integer" },
    createdAt: { type: "integer" },
    expiresAt: { type: "integer" },
    failure: REFUSAL,
    manifest: { type: ["object", "null"] },
    counts: {
      type: ["object", "null"],
      properties: { content: { type: "object", additionalProperties: { type: "integer" } }, media: { type: "integer" }, framing: { type: "integer" }, users: { type: "integer" } },
      required: ["content", "media", "framing", "users"],
    },
    mode: { type: ["string", "null"], enum: [...MODES, null] },
    conflictMode: { type: ["string", "null"], enum: [...CONFLICT_MODES, null] },
    includeBroken: { type: "boolean" },
    removeHiddenBlocks: { type: "boolean" },
    omitHiddenBlocks: { type: "boolean" },
    hiddenBlocks: { type: ["object", "null"], additionalProperties: { type: "integer" } },
    wave: { type: ["integer", "null"] },
    step: {
      type: ["object", "null"],
      description: "While an import runs its waves: the current wave as the current-th of the total waves it planned; null before it planned, in the relink pass that may follow, in every other phase and for an export",
      properties: { current: { type: "integer" }, total: { type: "integer" } },
      required: ["current", "total"],
    },
    summary: SUMMARY,
    overwrite: OVERWRITE_SUMMARY,
    blocking: { type: ["integer", "null"], description: "In phase checked: how many entries the check pass found conflicting, changed or invalid; null in every other phase and for an export" },
    stopBlocked: { type: ["boolean", "null"], description: "In phase checked: whether transfer.confirm with conflictMode stop refuses to start, because blocking is above 0; null in every other phase and for an export" },
    finishedAt: { type: ["integer", "null"] },
    sha256: { type: ["string", "null"] },
    progress: { type: "object", properties: { total: { type: "integer" }, settled: { type: "integer" } }, required: ["total", "settled"] },
    notChecked: { type: "array", items: { type: "object", properties: { pipeline: { type: "string" }, step: { type: "string" } }, required: ["pipeline", "step"] } },
  },
  required: ["id", "kind", "phase", "size", "received", "parts", "createdAt", "expiresAt", "failure", "manifest", "counts", "mode", "conflictMode", "includeBroken", "removeHiddenBlocks", "omitHiddenBlocks", "hiddenBlocks", "wave", "step", "summary", "overwrite", "blocking", "stopBlocked", "finishedAt", "notChecked"],
};

/** The jobs that have not ended yet, as `transfer.running` answers them. */
export const RUNNING: JsonSchema = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: ["import", "export"] },
          phase: { type: "string", enum: ["uploading", "uploaded", "staging", "staged", "checking", "checked", "importing", "relinking", "exporting", "packing"] },
          createdAt: { type: "integer" },
          userId: { type: "string" },
        },
        required: ["id", "kind", "phase", "createdAt", "userId"],
      },
    },
    total: { type: "integer" },
  },
  required: ["items", "total"],
};

const HIDDEN_BLOCKS: JsonSchema = { type: "array", items: { type: "object", properties: { field: { type: "string" }, count: { type: ["integer", "null"] } }, required: ["field", "count"] } };

const MISSING: JsonSchema = { type: "array", items: { type: "object", properties: { field: { type: "string" }, target: { type: "string" }, id: { type: "string" }, via: { type: "string", enum: ["field", "body"] } }, required: ["field", "target", "id", "via"] } };

/** One page of a job's report. */
export const REPORT: JsonSchema = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          entry: { type: "integer" },
          area: { type: "string", enum: ["content", "media", "framing", "users", "details", "flag"] },
          collection: { type: ["string", "null"] },
          locale: { type: ["string", "null"] },
          sourceId: { type: ["string", "null"] },
          targetId: { type: ["string", "null"] },
          label: { type: ["string", "null"] },
          check: { type: ["string", "null"], enum: ["new", "unchanged", "changed", "conflict", "invalid", null] },
          outcome: { type: ["string", "null"], enum: ["created", "updated", "unchanged", "skipped", "failed", "cancelled", "deferred", null] },
          reason: { type: ["string", "null"] },
          passes: { type: "array", items: { type: "string", enum: ["check", "import", "relink"] } },
          attempts: { type: "integer" },
          failure: { type: ["object", "null"], properties: { code: { type: "string" }, reason: { type: "string" }, step: { type: "string" }, message: { type: "string" }, fields: {} }, required: ["code"] },
          notes: { type: "array", items: { type: "object", properties: { reason: { type: "string" }, document: { type: "string" }, locale: { type: "string" }, field: { type: "string" }, value: { type: "string" }, written: { type: "string" } }, required: ["reason", "document"] } },
          problems: { type: "object", properties: { missing: MISSING, broken: MISSING, cycle: { type: "array", items: { type: "string" } }, defer: { type: "array", items: { type: "string" } }, path: { type: "object" }, hiddenBlocks: HIDDEN_BLOCKS }, required: [] },
          overwrite: OVERWRITE_PLAN,
        },
        required: ["entry", "area", "collection", "locale", "sourceId", "targetId", "label", "check", "outcome", "reason", "passes", "attempts", "failure", "notes", "problems", "overwrite"],
      },
    },
    total: { type: "integer" },
  },
  required: ["items", "total"],
};
