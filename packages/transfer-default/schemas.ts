import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { CORRECTED_OUTPUT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";

/** The modes `transfer.check` takes. */
export const MODES = ["migration", "import"];
/** The conflict modes `transfer.confirm` takes. */
export const CONFLICT_MODES = ["skip", "overwrite", "stop"];

const { markup: MARKUP } = CORRECTED_OUTPUT.properties._corrected.properties.corrections.items.properties;

const REFUSAL: JsonSchema = {
  type: ["object", "null"],
  properties: {
    reason: { type: "string" },
    message: { type: "string" },
    member: { type: "string" },
    line: { type: "integer" },
    limit: { type: "string" },
    cause: {
      type: "string",
      description: "For an export that could not read an area: the details.reason of the failed run, when it named one",
    },
    progressAt: {
      type: "integer",
      description: "For an export whose time was over: when it last finished a read, when that is known",
    },
  },
  required: ["reason", "message"],
};

const SUMMARY: JsonSchema = {
  type: ["object", "null"],
  additionalProperties: { type: "object", additionalProperties: { type: "integer" } },
};

const OVERWRITE_COUNTS: JsonSchema = {
  type: "object",
  properties: {
    neither: { type: "integer" },
    includeBroken: { type: "integer" },
    removeHiddenBlocks: { type: "integer" },
    both: { type: "integer" },
  },
  required: ["neither", "includeBroken", "removeHiddenBlocks", "both"],
};

const OVERWRITE_SUMMARY: JsonSchema = {
  type: ["object", "null"],
  description:
    "After the check pass of an import: how many entries an import with conflictMode overwrite writes over stored ones, under each choice of includeBroken and removeHiddenBlocks (neither, includeBroken alone, removeHiddenBlocks alone, both), in total and per area of summary",
  properties: { total: OVERWRITE_COUNTS, areas: { type: "object", additionalProperties: OVERWRITE_COUNTS } },
  required: ["total", "areas"],
};

const OVERWRITE_PLAN: JsonSchema = {
  type: ["object", "null"],
  description:
    "After the check pass of an import: what an import with conflictMode overwrite does with the entry. With every option of requires on, action replace writes over the stored entry, write writes one not stored yet, unchanged and skip (with reason) leave it alone; without one of requires it is skipped instead",
  properties: {
    action: { type: "string", enum: ["replace", "write", "unchanged", "skip"] },
    reason: { type: ["string", "null"] },
    requires: {
      type: "array",
      items: { type: "string", enum: ["includeBroken", "removeHiddenBlocks", "removeUndeclared"] },
    },
  },
  required: ["action", "reason", "requires"],
};

const BROKEN_COUNTS: JsonSchema = {
  type: "object",
  properties: {
    skipped: {
      type: "integer",
      description:
        "entries an import with conflictMode skip or stop skips with reason broken-reference or missing-target",
    },
    skippedOverwrite: { type: "integer", description: "the same with conflictMode overwrite" },
  },
  required: ["skipped", "skippedOverwrite"],
};
const BROKEN_SUMMARY: JsonSchema = {
  type: ["object", "null"],
  description:
    "After the check pass of an import: how many entries an import without includeBroken skips with reason broken-reference (ref fields, links or media ids that point at nothing) or missing-target (ref fields that point at such an entry), in total and per area of summary; null before it and for an export",
  properties: { total: BROKEN_COUNTS, areas: { type: "object", additionalProperties: BROKEN_COUNTS } },
  required: ["total", "areas"],
};

const INCOMPLETE_COUNTS: JsonSchema = {
  type: "object",
  properties: {
    skipped: {
      type: "integer",
      description: "entries an import with conflictMode skip or stop leaves out with reason incomplete",
    },
    skippedOverwrite: { type: "integer", description: "the same with conflictMode overwrite" },
    offline: {
      type: "integer",
      description: "entries an import with conflictMode skip or stop writes in the initial state",
    },
    offlineOverwrite: { type: "integer", description: "the same with conflictMode overwrite" },
  },
  required: ["skipped", "skippedOverwrite", "offline", "offlineOverwrite"],
};
const INCOMPLETE_CHOICES: JsonSchema = {
  type: "object",
  properties: {
    neither: INCOMPLETE_COUNTS,
    includeBroken: INCOMPLETE_COUNTS,
    removeHiddenBlocks: INCOMPLETE_COUNTS,
    both: INCOMPLETE_COUNTS,
  },
  required: ["neither", "includeBroken", "removeHiddenBlocks", "both"],
};
const INCOMPLETE_SUMMARY: JsonSchema = {
  type: ["object", "null"],
  description:
    "After the check pass of an import: how many entries would put an empty required field into live content, under each choice of includeBroken and removeHiddenBlocks (neither, includeBroken alone, removeHiddenBlocks alone, both), in total and per area of summary; null before it and for an export. Under one choice an entry counts at most once among broken, skipped and offline. Where the languages of a type share the state, an entry is not counted when its gap is filled only by a language this choice leaves out: it is written offline and the report names it. The entry's problems.incomplete names the fields",
  properties: { total: INCOMPLETE_CHOICES, areas: { type: "object", additionalProperties: INCOMPLETE_CHOICES } },
  required: ["total", "areas"],
};
const UNDECLARED_COUNTS = {
  parts: {
    type: "integer",
    description:
      "the parts in all of them; one in a field without languages counts for each language of the entry the file holds",
  },
  unhidden: {
    type: "integer",
    description:
      "hidden blocks, or blocks inside one, that become visible to visitors, because the parts hold the mark that hides them or the block they are in; counted like the parts",
  },
};
const UNDECLARED_IN_FILE: JsonSchema = {
  type: "object",
  properties: {
    entries: {
      type: "integer",
      description: "entries of the file that hold such parts and would be written, one entry per language",
    },
    ...UNDECLARED_COUNTS,
  },
  required: ["entries", "parts", "unhidden"],
};
const UNDECLARED_SUMMARY: JsonSchema = {
  type: ["object", "null"],
  description:
    "After the check pass of an import: what an import with removeUndeclared loses because the site does not declare it. entries, parts and unhidden count what conflictMode overwrite deletes of stored documents, inFile what the import leaves out of the entries of the file, for skip (stop counts like it) and overwrite. Without removeUndeclared it leaves all these entries as they are, and overwrite, broken and incomplete of the job count without them; the same three in here count with removeUndeclared. null before the check, for an export and when nothing is lost. The entry's problems.undeclared and problems.undeclaredInFile name the places",
  properties: {
    entries: { type: "integer", description: "entries whose stored document holds such parts, one entry per language" },
    ...UNDECLARED_COUNTS,
    inFile: {
      type: "object",
      properties: { skip: UNDECLARED_IN_FILE, overwrite: UNDECLARED_IN_FILE },
      required: ["skip", "overwrite"],
    },
    overwrite: { ...OVERWRITE_SUMMARY, type: "object" },
    broken: { ...BROKEN_SUMMARY, type: "object" },
    incomplete: { ...INCOMPLETE_SUMMARY, type: "object" },
  },
  required: ["entries", "parts", "unhidden", "inFile", "overwrite", "broken", "incomplete"],
};
const UNDECLARED_LOSS: JsonSchema = {
  type: "object",
  description:
    "Under undeclared what writing the entry over the stored document deletes there because the site no longer declares it, under undeclaredInFile what the entry holds in the file and the site does not declare, except in a field the stored document holds with the same value. places: the first of the parts, by JSON Pointer from the entry, kind type (a block of a type that is gone), member, or value (a whole stored field that is too large to be looked into, with the cause)",
  properties: {
    places: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          kind: { type: "string", enum: ["type", "member", "value"] },
          name: { type: "string" },
          cause: { type: "string" },
        },
        required: ["path", "kind", "name"],
      },
    },
    total: { type: "integer" },
    unhidden: {
      type: "integer",
      description:
        "hidden blocks, or blocks inside one, that become visible to visitors, because the parts hold the mark that hides them or the block they are in; counted like the parts",
    },
  },
  required: ["places", "total", "unhidden"],
};
const INCOMPLETE: JsonSchema = {
  type: "object",
  description:
    "The empty required fields the entry would bring into live content. action offline: it is written in the initial state; skip: it is not written, since a live document would get the gaps or the type has no state that is not live. shared: the languages of the document share the state, so the whole document stays offline",
  properties: {
    action: { type: "string", enum: ["offline", "skip"] },
    shared: { type: "boolean" },
    gaps: {
      type: "array",
      items: {
        type: "object",
        properties: {
          locale: { type: "string" },
          paths: { type: "array", items: { type: "string" } },
          total: { type: "integer" },
        },
        required: ["paths", "total"],
      },
    },
    total: { type: "integer" },
  },
  required: ["action", "gaps", "total"],
};

/** The body `transfer.startExport` and `transfer.describeExport` take. */
export const EXPORT_REQUEST: JsonSchema = {
  type: "object",
  properties: {
    content: { type: "array", items: { type: "string" } },
    media: { type: "boolean" },
    users: { type: "boolean" },
    locales: { type: "array", items: { type: "string" } },
    omitHiddenBlocks: { type: "boolean" },
  },
  additionalProperties: false,
};

/** The validation refusals (`400`) of an export request, which `transfer.startExport` and `transfer.describeExport` answer alike. */
export const EXPORT_REQUEST_REFUSALS =
  "nothing chosen, a collection, media or users no export pipeline reads, a locale the site does not have, or omitHiddenBlocks without a chosen collection whose export route names blockFields";

/** The message of a body that is not an export request. */
export const EXPORT_REQUEST_MALFORMED =
  "content and locales must be lists of names, media, users and omitHiddenBlocks booleans";

/** Per collection, the block fields `omitHiddenBlocks` applies to; empty when the server refuses `omitHiddenBlocks`. */
export const OMITTABLE_BLOCK_FIELDS: JsonSchema = {
  type: "object",
  additionalProperties: { type: "array", items: { type: "string" } },
};

/** A transfer job as the steps answer it. */
export const JOB: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    kind: { type: "string", enum: ["import", "export"] },
    phase: {
      type: "string",
      enum: [
        "uploading",
        "uploaded",
        "staging",
        "staged",
        "failed",
        "checking",
        "checked",
        "importing",
        "relinking",
        "exporting",
        "packing",
        "finished",
        "cancelled",
      ],
    },
    size: { type: "integer" },
    received: { type: "integer" },
    parts: { type: "integer" },
    createdAt: { type: "integer" },
    expiresAt: { type: "integer" },
    failure: REFUSAL,
    manifest: { type: ["object", "null"] },
    counts: {
      type: ["object", "null"],
      properties: {
        content: { type: "object", additionalProperties: { type: "integer" } },
        media: { type: "integer" },
        framing: { type: "integer" },
        users: { type: "integer" },
      },
      required: ["content", "media", "framing", "users"],
    },
    mode: { type: ["string", "null"], enum: [...MODES, null] },
    conflictMode: { type: ["string", "null"], enum: [...CONFLICT_MODES, null] },
    includeBroken: { type: "boolean" },
    removeHiddenBlocks: { type: "boolean" },
    removeUndeclared: { type: "boolean" },
    omitHiddenBlocks: { type: "boolean" },
    omittableBlockFields: {
      ...OMITTABLE_BLOCK_FIELDS,
      type: ["object", "null"],
      description:
        "Per collection, the block fields omitHiddenBlocks applies to, resolved as the server's refusal resolves them: for an import once staged, the json fields of the file's collections that their export routes name in blockFields (transfer.check refuses omitHiddenBlocks while it is empty); for an export, the blockFields of its chosen collections, resolved when it started; null before an import is staged",
    },
    hiddenBlocks: { type: ["object", "null"], additionalProperties: { type: "integer" } },
    wave: { type: ["integer", "null"] },
    step: {
      type: ["object", "null"],
      description:
        "While an import runs its waves: the current wave as the current-th of the total waves it planned; null before it planned, in the relink pass that may follow, in every other phase and for an export",
      properties: { current: { type: "integer" }, total: { type: "integer" } },
      required: ["current", "total"],
    },
    summary: SUMMARY,
    overwrite: OVERWRITE_SUMMARY,
    broken: BROKEN_SUMMARY,
    incomplete: INCOMPLETE_SUMMARY,
    undeclared: UNDECLARED_SUMMARY,
    blocking: {
      type: ["integer", "null"],
      description:
        "In phase checked: how many entries the check pass found conflicting, changed or invalid; null in every other phase and for an export",
    },
    stopBlocked: {
      type: ["boolean", "null"],
      description:
        "In phase checked: whether transfer.confirm with conflictMode stop refuses to start, because blocking is above 0; null in every other phase and for an export",
    },
    finishedAt: { type: ["integer", "null"] },
    sha256: { type: ["string", "null"] },
    progress: {
      type: "object",
      properties: { total: { type: "integer" }, settled: { type: "integer" } },
      required: ["total", "settled"],
    },
    notChecked: {
      type: "array",
      items: {
        type: "object",
        properties: { pipeline: { type: "string" }, step: { type: "string" } },
        required: ["pipeline", "step"],
      },
    },
  },
  required: [
    "id",
    "kind",
    "phase",
    "size",
    "received",
    "parts",
    "createdAt",
    "expiresAt",
    "failure",
    "manifest",
    "counts",
    "mode",
    "conflictMode",
    "includeBroken",
    "removeHiddenBlocks",
    "removeUndeclared",
    "omitHiddenBlocks",
    "omittableBlockFields",
    "hiddenBlocks",
    "wave",
    "step",
    "summary",
    "overwrite",
    "broken",
    "incomplete",
    "undeclared",
    "blocking",
    "stopBlocked",
    "finishedAt",
    "notChecked",
  ],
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
          phase: {
            type: "string",
            enum: [
              "uploading",
              "uploaded",
              "staging",
              "staged",
              "checking",
              "checked",
              "importing",
              "relinking",
              "exporting",
              "packing",
            ],
          },
          createdAt: { type: "integer" },
          mine: { type: "boolean" },
        },
        required: ["id", "kind", "phase", "createdAt", "mine"],
      },
    },
    total: { type: "integer" },
  },
  required: ["items", "total"],
};

const HIDDEN_BLOCKS: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: { field: { type: "string" }, count: { type: ["integer", "null"] } },
    required: ["field", "count"],
  },
};

const MISSING: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: {
      field: { type: "string" },
      target: { type: "string" },
      id: { type: "string" },
      via: { type: "string", enum: ["field", "body"] },
    },
    required: ["field", "target", "id", "via"],
  },
};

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
          outcome: {
            type: ["string", "null"],
            enum: ["created", "updated", "unchanged", "skipped", "failed", "cancelled", "deferred", null],
          },
          reason: { type: ["string", "null"] },
          passes: { type: "array", items: { type: "string", enum: ["check", "import", "relink"] } },
          attempts: { type: "integer" },
          failure: {
            type: ["object", "null"],
            properties: {
              code: { type: "string" },
              reason: { type: "string" },
              step: { type: "string" },
              message: { type: "string" },
              fields: {
                description:
                  "What the failing step names per field; for an entry an export failed at, a list of field, message and, for a value that is too long, limit",
              },
            },
            required: ["code"],
          },
          notes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                reason: { type: "string" },
                document: { type: "string" },
                locale: { type: "string" },
                field: { type: "string" },
                value: { type: "string" },
                written: { type: "string" },
                path: { type: "string" },
                changes: { type: "array", items: { type: "string" } },
                removed: { type: "array", items: { type: "string" } },
                markup: MARKUP,
                total: { type: "integer" },
                counts: { type: "object", additionalProperties: { type: "integer" } },
              },
              required: ["reason", "document"],
              description:
                "`path`, `changes`, `removed` and `markup` stand in a note with the reason `corrected`, `total` and `counts` in one with the reason `corrected-more`",
            },
          },
          problems: {
            type: "object",
            properties: {
              matches: {
                type: "array",
                items: { type: "string" },
                description:
                  "The ids of the stored documents an entry matches when its unique values lead to different ones: it is a conflict in every language, and nothing is written",
              },
              missing: MISSING,
              broken: MISSING,
              cycle: { type: "array", items: { type: "string" } },
              defer: { type: "array", items: { type: "string" } },
              path: { type: "object" },
              hiddenBlocks: HIDDEN_BLOCKS,
              undeclared: UNDECLARED_LOSS,
              undeclaredInFile: UNDECLARED_LOSS,
              incomplete: INCOMPLETE,
            },
            required: [],
          },
          overwrite: OVERWRITE_PLAN,
        },
        required: [
          "entry",
          "area",
          "collection",
          "locale",
          "sourceId",
          "targetId",
          "label",
          "check",
          "outcome",
          "reason",
          "passes",
          "attempts",
          "failure",
          "notes",
          "problems",
          "overwrite",
        ],
      },
    },
    total: { type: "integer" },
  },
  required: ["items", "total"],
};
