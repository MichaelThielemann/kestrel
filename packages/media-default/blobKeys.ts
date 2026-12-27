import { configSchema } from "./module.ts";
import { publicTreeOf } from "./impl.ts";

/** One kind of blob key the module writes: `prefix` followed by `pattern`. */
export interface BlobKeyTemplate {
  name: string;
  /** The config options `prefix` is built from. */
  option: string;
  prefix: string;
  /** `{placeholder}` stands for one path segment without `/`; every other character stands for itself. */
  pattern: string;
}

/** The blob keys media/default writes with `input` as its config: the original of every item and, with `publicCopy`, its public copy. */
export function blobKeyTemplates(input: unknown): BlobKeyTemplate[] {
  const config = configSchema.parse(input);
  const templates: BlobKeyTemplate[] = [
    { name: "original", option: "prefix", prefix: config.prefix, pattern: "{id}/{name}" },
  ];
  if (config.publicCopy !== undefined)
    templates.push({
      name: "public copy",
      option: "publicCopy.prefix, publicPath",
      prefix: publicTreeOf(config),
      pattern: "{id}/{name}",
    });
  return templates;
}
