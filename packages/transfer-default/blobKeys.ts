import { configSchema } from "./config.ts";

/** One kind of blob key the module writes: `prefix` followed by `pattern`. */
export interface BlobKeyTemplate {
  name: string;
  /** The config options `prefix` is built from. */
  option: string;
  prefix: string;
  /** `{placeholder}` stands for one path segment without `/`; every other character stands for itself. */
  pattern: string;
}

/** The blob keys transfer/default writes with `input` as its config: the parts of an uploaded file, the parts of an export archive and the media files an import stages. */
export function blobKeyTemplates(input: unknown): BlobKeyTemplate[] {
  const config = configSchema.parse(input);
  return [
    { name: "part of an uploaded file", option: "prefix", prefix: config.prefix, pattern: "uploads/{job}/{part}" },
    {
      name: "part of an export archive",
      option: "prefix",
      prefix: config.prefix,
      pattern: "uploads/{job}/{archive}/{part}",
    },
    {
      name: "media file staged by an import",
      option: "prefix",
      prefix: config.prefix,
      pattern: "jobs/{job}/files/{file}/{chunk}",
    },
  ];
}
