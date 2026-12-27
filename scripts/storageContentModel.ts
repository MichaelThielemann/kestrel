import type { FieldType } from "../packages/contracts/src/content.ts";

const EVERY_TYPE = {
  text: true,
  richtext: true,
  slug: true,
  enum: true,
  ref: true,
  number: true,
  date: true,
  boolean: true,
  json: true,
} satisfies Record<FieldType, true>;
const FIELD_TYPES = Object.keys(EVERY_TYPE).filter((type): type is FieldType => Object.hasOwn(EVERY_TYPE, type));

/** The collection content-default derives from the fixed model the storage-shape lock records. */
export const CONTENT_FIXTURE_COLLECTION = "storage_fields";

/** The locales of the fixed content model. */
export const CONTENT_FIXTURE_LOCALES = ["de", "en"] as const;

function extras(type: FieldType): Record<string, unknown> {
  if (type === "enum") return { options: ["a", "b"] };
  if (type === "ref") return { to: CONTENT_FIXTURE_COLLECTION };
  return {};
}

/** Every field type content-default supports, once unlocalized, once localized and once unique. */
export const CONTENT_FIXTURE_TYPES: Record<string, unknown> = {
  [CONTENT_FIXTURE_COLLECTION]: {
    kind: "multi",
    fields: Object.fromEntries(
      FIELD_TYPES.flatMap((type) => [
        [type, { type, ...extras(type) }],
        [`${type}_localized`, { type, localized: true, ...extras(type) }],
        [`${type}_unique`, { type, unique: true, ...extras(type) }],
      ]),
    ),
  },
};
