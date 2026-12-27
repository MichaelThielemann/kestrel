import {
  BREAK_ADDRESSES,
  BREAK_REFERENCES,
  consentSchema,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { GAP_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { CORRECTED_OUTPUT, PATH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { LENGTH_LIMITS, textOfAtMost } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { REPLACED_ANSWER, REPLACED_CHOICES } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";

/** The most items one page of `bulk.list` or `bulk.job` holds, and how many it holds when the request names no `limit`. */
export const MAX_LIMIT = 100;
export const DEFAULT_LIMIT = 20;

/** The query of a paged read. */
export const PAGE_QUERY: Record<string, JsonSchema> = {
  limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
  offset: { type: "integer", minimum: 0 },
};

const cause = (codes: string): JsonSchema => ({
  type: "object",
  description: codes,
  properties: { code: { type: "string" }, message: { type: "string" }, fix: { type: "string" } },
  required: ["code", "message", "fix"],
});

const JOB_PROPERTIES: Record<string, JsonSchema> = {
  id: { type: "string" },
  action: { type: "string", description: "The action as the start route names it; an open list" },
  collection: { type: "string", description: "The collection of the entries, media for media" },
  body: {
    type: "object",
    additionalProperties: true,
    description:
      "The body every entry runs with, such as a status, a locale or a comment: the one the start was sent, with the fields the action sets and the folder of a move as it is stored; empty when there is none",
  },
  query: {
    type: "object",
    additionalProperties: { type: "string" },
    description:
      "The query every entry runs with, such as the locale of a transition, as the start was sent it; empty when there is none",
  },
  total: { type: "integer" },
  done: { type: "integer" },
  failed: { type: "integer" },
  open: { type: "integer", description: "The entries without an outcome" },
  retryable: { type: "integer", description: "How many of the failed entries bulk.retry tries again" },
  state: { type: "string", description: "running, cancelling, finished, cancelled or stopped; an open list" },
  stop: cause("Why a stopped job stopped: account-blocked, right-withdrawn or action-gone; an open list"),
  rests: cause("Why no entry of a job under way is started: local-start; an open list"),
  expiresAt: { type: "integer", description: "When an ended job is removed" },
};
const JOB_REQUIRED = [
  "id",
  "action",
  "collection",
  "body",
  "query",
  "total",
  "done",
  "failed",
  "open",
  "retryable",
  "state",
];

/** A job as `bulk.start`, `bulk.cancel` and `bulk.retry` answer it. */
export const JOB: JsonSchema = { type: "object", properties: JOB_PROPERTIES, required: JOB_REQUIRED };

/** The page `bulk.list` answers. */
export const JOBS_PAGE: JsonSchema = {
  type: "object",
  properties: { items: { type: "array", items: JOB }, total: { type: "integer" } },
  required: ["items", "total"],
};

const FAILURE_PROPERTIES: Record<string, JsonSchema> = {
  id: { type: "string" },
  code: { type: "string" },
  message: { type: "string" },
  step: {
    type: "string",
    description:
      "The step that refused the entry, as the error answer of a single request names it, without its argument ?optional for the version check of a delete; absent when no step did, such as for a lost run",
  },
  details: { type: "object", additionalProperties: true },
  fix: { type: "string" },
  retryable: { type: "boolean" },
  written: {
    type: "boolean",
    description:
      "true when the change is stored although the entry failed, since a later step failed or its run was lost behind the change; absent when nothing was written, and when writtenUnknown is set",
  },
  writtenUnknown: {
    type: "boolean",
    description:
      "true for a medium of which nobody knows whether the change is stored, since the step that makes it failed halfway or every run was lost; bulk.retry recognises what is done already",
  },
  runId: { type: "string", description: "The run to look for in the log, for a failure with status 500 or above" },
};
const FAILURE_REQUIRED = ["id", "code", "message", "retryable"];

const TRANSLATION_FAILURE: JsonSchema = {
  type: "object",
  properties: {
    ...FAILURE_PROPERTIES,
    locale: { type: ["string", "null"], description: "The language of the translation" },
  },
  required: [...FAILURE_REQUIRED, "locale"],
};

const FAILURE: JsonSchema = {
  type: "object",
  properties: {
    ...FAILURE_PROPERTIES,
    translations: {
      type: "array",
      items: TRANSLATION_FAILURE,
      description:
        "For a document that is back from the trash, the translations of it that failed, each under the id of its own entry there; one without written is still in the trash",
    },
  },
  required: FAILURE_REQUIRED,
};

const { _corrected: CORRECTED } = CORRECTED_OUTPUT.properties;
const { corrections: CORRECTIONS } = CORRECTED.properties;
const { path, changes, removed, markup } = CORRECTIONS.items.properties;

const CORRECTED_ENTRY: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    documentId: {
      type: "string",
      description:
        "The document to lead to, for an entry from the trash; absent for any other, whose id is the document or the medium",
    },
    _corrected: {
      ...CORRECTED,
      description:
        "The values stored in another form than the action gave them, or than the trash held them, in the document and its translations together",
      properties: {
        ...CORRECTED.properties,
        corrections: {
          ...CORRECTIONS,
          description: `The first ${CORRECTIONS.maxItems} of them, in the order they came back`,
          items: {
            ...CORRECTIONS.items,
            properties: {
              path: {
                ...path,
                description: `JSON Pointer into the body of the entry, or into the fields the trash held; one longer than ${PATH_LIMIT} characters is cut to its first and last ${PATH_LIMIT / 2} with \`…\` between them; the document holds the value`,
              },
              changes,
              removed,
              markup,
              locale: {
                type: "string",
                description: "The language the value was written in; absent in a collection without languages",
              },
            },
          },
        },
      },
    },
  },
  required: ["id", "_corrected"],
};

const gapsEntry = (member: "_incomplete" | "_unoffered", description: string): JsonSchema => ({
  type: "object",
  properties: {
    id: { type: "string" },
    documentId: { type: "string", description: "The document to lead to" },
    [member]: {
      type: "object",
      description,
      properties: {
        gaps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              locale: { type: "string", description: "Absent in a collection without languages" },
              paths: { type: "array", items: { type: "string" }, description: "JSON Pointers into the document" },
              total: { type: "integer" },
            },
            required: ["paths", "total"],
          },
        },
        total: { type: "integer" },
      },
      required: ["gaps", "total"],
    },
  },
  required: ["id", "documentId", member],
});

const gapsList = (member: "_incomplete" | "_unoffered", description: string): JsonSchema => ({
  type: "object",
  description,
  properties: {
    items: {
      type: "array",
      items: gapsEntry(
        member,
        `At most ${GAP_LIMIT} paths in all, in the order they came back; every total counts all`,
      ),
    },
    total: { type: "integer" },
  },
  required: ["items", "total"],
});

const UNDECLARED_ENTRY: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    documentId: { type: "string", description: "The document to lead to" },
    _undeclared: {
      type: "object",
      description: "What it holds although the site no longer declares it",
      properties: {
        places: {
          type: "array",
          items: {
            type: "object",
            properties: {
              locale: { type: "string", description: "Absent in a collection without languages" },
              path: { type: "string", description: "JSON Pointer into the document" },
              kind: { type: "string", enum: ["type", "member"] },
              name: { type: "string" },
            },
            required: ["path", "kind", "name"],
          },
        },
        total: { type: "integer" },
      },
      required: ["places", "total"],
    },
  },
  required: ["id", "documentId", "_undeclared"],
};

const REPLACED_ENTRY: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    documentId: { type: "string", description: "The document to lead to" },
    [REPLACED_ANSWER]: REPLACED_CHOICES,
  },
  required: ["id", "documentId", REPLACED_ANSWER],
};

/** A job with a page of its failures, one of the entries without an outcome and one of those with a corrected value, as `bulk.job` answers it. */
export const JOB_DETAIL: JsonSchema = {
  type: "object",
  properties: {
    ...JOB_PROPERTIES,
    failures: {
      type: "object",
      properties: { items: { type: "array", items: FAILURE }, total: { type: "integer" } },
      required: ["items", "total"],
    },
    restored: {
      type: "object",
      description: "Of a restore only: the entries it brought back, each with its document",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              documentId: { type: "string", description: "The document to lead to" },
            },
            required: ["id", "documentId"],
          },
        },
        total: { type: "integer" },
      },
      required: ["items", "total"],
    },
    left: {
      type: "object",
      description: "The ids of the entries without an outcome",
      properties: { items: { type: "array", items: { type: "string" } }, total: { type: "integer" } },
      required: ["items", "total"],
    },
    corrected: {
      type: "object",
      description:
        "The entries of which a value was stored in another form than the action gave it or the trash held it",
      properties: { items: { type: "array", items: CORRECTED_ENTRY }, total: { type: "integer" } },
      required: ["items", "total"],
    },
    incomplete: gapsList(
      "_incomplete",
      "The restored entries that have empty required places; missing while there is none",
    ),
    unoffered: gapsList(
      "_unoffered",
      "The restored entries that hold a value its choice does not offer, which the next save of the field refuses; missing while there is none",
    ),
    undeclared: {
      type: "object",
      description:
        "The restored entries that hold parts the site no longer declares, which visitors do not get; missing while there is none",
      properties: {
        items: {
          type: "array",
          items: UNDECLARED_ENTRY,
          description: `At most ${GAP_LIMIT} parts each, in the order they came back; every total counts all`,
        },
        total: { type: "integer" },
      },
      required: ["items", "total"],
    },
    replaced: {
      type: "object",
      description:
        "The restored entries with a choice that came back as another one, since the site no longer offers what they held; missing while there is none",
      properties: { items: { type: "array", items: REPLACED_ENTRY }, total: { type: "integer" } },
      required: ["items", "total"],
    },
  },
  required: [...JOB_REQUIRED, "failures", "left", "corrected"],
};

const startRequest = (fields: Record<string, JsonSchema>): JsonSchema => ({
  type: "object",
  properties: {
    requestKey: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "A value the client makes up per start; a repeated request with it gets the same job",
    },
    selection: {
      type: "object",
      properties: {
        kind: { type: "string", description: "entries, or for a restore from the trash job; an open list" },
        job: {
          type: "string",
          description:
            "With kind job: the caller's ended job whose deleted documents are restored, exactly those and none that was in the trash before; not together with entries",
        },
        entries: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string", minLength: 1 },
              updatedAt: {
                type: "integer",
                minimum: 0,
                description:
                  "The version the entry was read in; for a restore, with a document id in id, the version the document was deleted in, and with translationOf the version of that document, which is compared before the translation is written onto it",
              },
              translationOf: {
                type: "string",
                minLength: 1,
                description:
                  "For an entry of the trash that is a translation taken out of a stored document: the id of that document",
              },
              [BREAK_REFERENCES]: consentSchema("may be left with a broken reference by the delete of this entry"),
              [BREAK_ADDRESSES]: consentSchema("may lose their address with the delete of this entry"),
            },
            required: ["id"],
            additionalProperties: false,
          },
        },
      },
      required: ["kind"],
      additionalProperties: true,
    },
    body: {
      type: "object",
      properties: fields,
      additionalProperties: true,
      description: "The body the run of each entry gets",
    },
    query: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "The query the run of each entry gets",
    },
  },
  required: ["requestKey", "selection"],
  additionalProperties: false,
});

/** The body `bulk.start` takes. */
export const START_REQUEST: JsonSchema = startRequest({});

/** The body `bulk.start` takes for a move of media. */
export const MOVE_REQUEST: JsonSchema = startRequest({
  folder: { ...textOfAtMost(LENGTH_LIMITS.mediaFolder), description: 'For a move, the target folder, "" for the root' },
});
