import type { z } from "zod";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { IMAGE_PATHS, MEDIA_PATHS, MEDIA_TYPE } from "./datamedia.ts";
import { planData, type CollectionPlan, type FieldPlan, type JsonCut } from "./dataplan.ts";
import { configSchema } from "./module.ts";

function pathsOf(cut: JsonCut): string[] {
  return cut.members === null ? [cut.path] : [...cut.members.values()].flatMap(pathsOf);
}

/**
 * The paths the data files publish with this configuration, per content type, in the notation of a field grant:
 * `name`, `openingHours[].day`, and the path alone for a json field that is published as a whole. The fields of a
 * referenced entry stand under its own type, so a type can be named that `data.collections` does not list. `id`,
 * `_path` for a type whose entries have pages, and `_lang` where `fallback` can fill a field are among them. A link in
 * a rich text field is published as the path of its page, so with such a field `_path` stands under every type of
 * `types`. A field that only `sort` names is missing: its values are not in the files, but the order of the entries
 * tells something about them. It derives from the same plan as the files, and throws for a configuration that boot
 * refuses.
 *
 * The public object of a file in the media library stands under `media` when a field names one. `images: false` leaves
 * out what only a provider of `images@1` fills, for a composition without one.
 */
export function publishedDataFields(
  config: Pick<z.input<typeof configSchema>, "data" | "types">,
  model: ContentModel,
  options: { images?: boolean } = {},
): Record<string, string[]> {
  const published = new Map<string, Set<string>>();
  const add = (plan: CollectionPlan, fields: readonly FieldPlan[]): void => {
    const paths = published.get(plan.type) ?? new Set(["id", ...(plan.page ? ["_path"] : [])]);
    published.set(plan.type, paths);
    for (const field of fields) {
      for (const path of field.kind === "json" ? pathsOf(field.cut) : [field.name]) paths.add(path);
      if (field.kind === "relation") add(field.target, field.fields);
      if (field.kind === "media")
        published.set(MEDIA_TYPE, new Set([...MEDIA_PATHS, ...(options.images === false ? [] : IMAGE_PATHS)]));
    }
    if (plan.fallback && (model.locales?.length ?? 0) > 1 && fields.some((field) => plan.localized.has(field.name)))
      paths.add("_lang");
  };
  const parsed = configSchema.parse({ types: config.types, data: config.data });
  const sources = [...planData(parsed, model).values()];
  for (const { plan } of sources) add(plan, plan.fields);
  if (sources.some((source) => source.linked))
    for (const type of Object.keys(parsed.types))
      published.set(type, (published.get(type) ?? new Set<string>()).add("_path"));
  return Object.fromEntries([...published].map(([type, paths]) => [type, [...paths]]));
}
