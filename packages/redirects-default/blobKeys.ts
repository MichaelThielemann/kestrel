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

/** The blob keys redirects/default writes with `input` as its config: the published redirect list. */
export function blobKeyTemplates(input: unknown): BlobKeyTemplate[] {
  const config = configSchema.parse(input);
  return [{ name: "redirect list", option: "prefix, key", prefix: config.prefix, pattern: config.key }];
}
