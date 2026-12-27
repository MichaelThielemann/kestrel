/** What `content.translationState` answers. */
export const STATE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    source: { type: "string", description: "the default locale" },
    sourceChangedAt: {
      type: ["number", "null"],
      description: "when the localized content of the default locale last changed; null if that is not known",
    },
    locales: {
      type: "object",
      additionalProperties: {
        type: "object",
        properties: {
          translated: { type: "boolean", description: "the document has this locale, as _translations says" },
          stored: {
            type: "boolean",
            description:
              "something was stored in this locale: it is translated, or it was begun and lacks a required field that is no text, such as its address",
          },
          changedAt: {
            type: ["number", "null"],
            description: "when the localized content of this locale last changed; null if that is not known",
          },
          basedOn: {
            type: ["number", "null"],
            description: "the sourceChangedAt this locale was saved or confirmed on; null if that is not known",
          },
          stale: { type: "boolean", description: "translated, and the default locale changed after it" },
        },
        required: ["translated", "stored", "changedAt", "basedOn", "stale"],
      },
    },
  },
  required: ["id", "source", "sourceChangedAt", "locales"],
};

const FIELD_SCHEMA = {
  oneOf: [
    { type: "string" },
    {
      type: "object",
      properties: {
        type: { type: "string" },
        required: { type: "boolean" },
        unique: { type: "boolean" },
        localized: { type: "boolean" },
        options: { type: "array", items: { type: "string" } },
        to: { type: "string" },
      },
      required: ["type"],
      additionalProperties: false,
    },
  ],
};

/** What `content.describeModel` answers. */
export const MODEL_SCHEMA = {
  type: "object",
  properties: {
    locales: { type: "array", items: { type: "string" } },
    defaultLocale: { type: "string" },
    types: {
      type: "object",
      additionalProperties: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["single", "multi"] },
          fields: { type: "object", additionalProperties: FIELD_SCHEMA },
          completeWhen: {
            type: "object",
            properties: { field: { type: "string" }, equals: { type: "string" } },
            required: ["field", "equals"],
          },
        },
        required: ["kind", "fields"],
      },
    },
  },
  required: ["types"],
};
