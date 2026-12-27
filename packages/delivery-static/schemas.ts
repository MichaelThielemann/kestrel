import { DELIVERY_REASONS } from "./reasons.ts";

const NULLABLE_NUMBER = { type: ["number", "null"] };
const NULLABLE_STRING = { type: ["string", "null"] };
const REASON = {
  type: "string",
  enum: Object.keys(DELIVERY_REASONS),
  description:
    "why the error beside it came about; absent when the cause is not known. A later minor release may add values, and a client treats one it does not know as an absent one",
};
const STATE = { type: "string", enum: ["live", "error", "draft", "withheld"] };

const FILES_KEPT = { type: "boolean" };

function withheldVariants(properties: Record<string, unknown>, required: string[]) {
  return [
    {
      type: "object",
      properties: {
        ...properties,
        reason: { type: "string", enum: ["redirected"] },
        target: { type: "string" },
        filesKept: FILES_KEPT,
      },
      required: [...required, "reason", "target", "filesKept"],
    },
    {
      type: "object",
      properties: { ...properties, reason: { type: "string", enum: ["gone"] }, filesKept: FILES_KEPT },
      required: [...required, "reason", "filesKept"],
    },
  ];
}

export const STATUS_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string" },
    docId: { type: "string" },
    locale: { type: "string" },
    state: STATE,
    path: NULLABLE_STRING,
    error: NULLABLE_STRING,
    reason: REASON,
    failedPath: { type: "string" },
    failedAsset: { type: "string" },
    withheld: { anyOf: [...withheldVariants({}, []), { type: "null" }] },
    publishedAt: NULLABLE_NUMBER,
    updatedAt: { type: "number" },
    sourceUpdatedAt: NULLABLE_NUMBER,
    stale: { type: "boolean" },
    staleSince: NULLABLE_NUMBER,
    staleFailed: { type: "boolean" },
    staleError: NULLABLE_STRING,
    staleReason: REASON,
    dependencies: NULLABLE_NUMBER,
  },
  required: [
    "type",
    "docId",
    "locale",
    "state",
    "withheld",
    "updatedAt",
    "sourceUpdatedAt",
    "stale",
    "staleSince",
    "staleFailed",
    "staleError",
    "dependencies",
  ],
};

export const MARKED = { type: "object", properties: { marked: { type: "integer" } }, required: ["marked"] };

const EXPORT_OUTCOME = {
  type: ["object", "null"],
  properties: {
    at: { type: "number" },
    entries: { type: "integer" },
    error: NULLABLE_STRING,
    reason: REASON,
    skipped: { type: "boolean" },
  },
  required: ["at", "entries", "error", "skipped"],
};

const LLMS_FULL_EXPORT_OUTCOME = {
  ...EXPORT_OUTCOME,
  properties: {
    ...EXPORT_OUTCOME.properties,
    withoutText: {
      type: "integer",
      description:
        "how many pages the file lists without their text, because their elements nest too deep to be converted to Markdown; absent when there is none",
    },
  },
};

export const UNDELIVERED_COUNTS = {
  type: "array",
  items: {
    type: "object",
    properties: { type: { type: "string" }, locale: { type: "string" }, count: { type: "integer" } },
    required: ["type", "locale", "count"],
  },
};

export const STALE_STATUS_SCHEMA = {
  type: "object",
  properties: {
    stale: { type: "integer" },
    failed: { type: "integer" },
    rendering: { type: "integer" },
    unknown: { type: "integer" },
    oldestStaleAt: NULLABLE_NUMBER,
    abandoned: { type: "integer" },
    exports: {
      type: "object",
      properties: {
        indexes: EXPORT_OUTCOME,
        llmsFull: LLMS_FULL_EXPORT_OUTCOME,
        search: EXPORT_OUTCOME,
        data: EXPORT_OUTCOME,
      },
      required: ["indexes", "llmsFull", "search", "data"],
    },
    undelivered: {
      type: ["object", "null"],
      properties: { at: { type: "number" }, outputs: UNDELIVERED_COUNTS },
      required: ["at", "outputs"],
    },
    orphans: {
      type: ["object", "null"],
      properties: { at: { type: "number" }, count: { type: "integer" } },
      required: ["at", "count"],
    },
    withheld: {
      type: "object",
      properties: {
        redirected: { type: "integer" },
        gone: { type: "integer" },
        redirectedFiles: { type: "string", enum: ["keep", "remove"] },
      },
      required: ["redirected", "gone", "redirectedFiles"],
    },
    failures: {
      type: "object",
      properties: { total: { type: "integer" }, retrying: { type: "integer" }, withoutType: { type: "integer" } },
      required: ["total", "retrying", "withoutType"],
    },
    removals: { type: "integer" },
  },
  required: [
    "stale",
    "failed",
    "rendering",
    "unknown",
    "oldestStaleAt",
    "abandoned",
    "exports",
    "undelivered",
    "orphans",
    "withheld",
    "failures",
    "removals",
  ],
};

export const TYPE_STATUS_SCHEMA = {
  type: "object",
  properties: {
    failures: {
      type: "object",
      properties: {
        total: { type: "integer" },
        outputs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string" },
              docId: { type: "string" },
              locale: { type: "string" },
              path: { type: ["string", "null"] },
              failedPath: { type: "string" },
              failedAsset: { type: "string" },
              what: { type: "string", enum: ["render", "removal"] },
              error: { type: "string" },
              reason: REASON,
              since: { type: "number" },
              attemptsLeft: { type: "integer" },
            },
            required: ["type", "docId", "locale", "path", "what", "error", "since", "attemptsLeft"],
          },
        },
      },
      required: ["total", "outputs"],
    },
    withheld: {
      type: "object",
      properties: {
        redirected: { type: "integer" },
        gone: { type: "integer" },
        outputs: {
          type: "array",
          items: {
            anyOf: withheldVariants(
              {
                type: { type: "string" },
                docId: { type: "string" },
                locale: { type: "string" },
                path: { type: "string" },
              },
              ["type", "docId", "locale", "path"],
            ),
          },
        },
      },
      required: ["redirected", "gone", "outputs"],
    },
    withoutText: {
      type: "object",
      description:
        "the pages llms-full.txt lists without their text, because their elements nest too deep to be converted to Markdown",
      properties: {
        total: { type: "integer" },
        outputs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string" },
              docId: { type: "string" },
              locale: { type: "string" },
              path: { type: "string" },
            },
            required: ["type", "docId", "locale", "path"],
          },
        },
      },
      required: ["total", "outputs"],
    },
  },
  required: ["failures", "withheld", "withoutText"],
};

export const ENTRIES = { type: "object", properties: { entries: { type: "integer" } }, required: ["entries"] };
