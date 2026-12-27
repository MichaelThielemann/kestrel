import { configSchema } from "./module.ts";

/** One kind of blob key the module writes: `prefix` followed by `pattern`. */
export interface BlobKeyTemplate {
  name: string;
  /** The config options `prefix` is built from. */
  option: string;
  prefix: string;
  /** `{placeholder}` stands for one path segment without `/`; every other character stands for itself. */
  pattern: string;
}

/** The blob keys images/default writes with `input` as its config: every variant and, with `publicCopy`, its public copy next to the public copy of its original. */
export function blobKeyTemplates(input: unknown): BlobKeyTemplate[] {
  const config = configSchema.parse(input);
  const templates: BlobKeyTemplate[] = [
    { name: "variant", option: "prefix", prefix: config.prefix, pattern: "{mediaId}/{size}.{extension}" },
  ];
  if (config.publicCopy !== undefined) {
    templates.push({
      name: "public copy of a variant",
      option: "publicCopy.prefix, publicPath",
      prefix: `${config.publicCopy.prefix}${config.publicPath.slice(1)}/`,
      pattern: "{mediaId}/variants/{size}.{extension}",
    });
  }
  return templates;
}
