import { configSchema } from "./module.ts";
import { INDEX_FILE_NAMES, ROBOTS_KEY, SITEMAP_KEY, type IndexFileName } from "./indexes.ts";
import { LLMS_FULL_KEY, LLMS_KEY } from "./llms.ts";
import { DATA_DIRECTORY } from "./data-format.ts";
import { SEARCH_DIRECTORY } from "./search.ts";

/** One kind of blob key the module writes: `prefix` followed by `pattern`. */
export interface BlobKeyTemplate {
  name: string;
  /** The config options `prefix` is built from. */
  option: string;
  prefix: string;
  /** `{placeholder}` stands for one path segment without `/` (`{extension}` for a file extension without `.`), `{placeholder/}` for any number of segments that each end in `/`; every other character stands for itself. */
  pattern: string;
}

/**
 * The blob keys delivery/static writes with `input` as its config: the rendered output of every published path
 * and the index files the config turns on. A renderer asset and its gzip copy are written at the path the renderer names and have no
 * template here.
 */
export function blobKeyTemplates(input: unknown): BlobKeyTemplate[] {
  const config = configSchema.parse(input);
  const written: Record<IndexFileName, boolean> = {
    [SITEMAP_KEY]: config.sitemap && config.siteUrl !== undefined,
    [ROBOTS_KEY]: config.robots !== false,
    [LLMS_KEY]: true,
    [LLMS_FULL_KEY]: config.llms.full,
  };
  const files: Array<{ name: string; pattern: string }> = INDEX_FILE_NAMES.filter((file) => written[file]).map(
    (file) => ({ name: file, pattern: file }),
  );
  if (config.search.enabled) files.push({ name: "search index", pattern: `${SEARCH_DIRECTORY}{locale}.json` });
  if (Object.keys(config.data.collections).length > 0)
    files.push({ name: "data file", pattern: `${DATA_DIRECTORY}{collection}/{file}.json` });
  return [
    { name: "rendered output", option: "prefix", prefix: config.prefix, pattern: "{path/}index.{extension}" },
    ...files.map(({ name, pattern }) => ({ name, option: "prefix", prefix: config.prefix, pattern })),
    ...(config.precompress
      ? [
          {
            name: "gzip copy of a rendered output",
            option: "prefix",
            prefix: config.prefix,
            pattern: "{path/}index.{extension}.gz",
          },
          ...files.map(({ name, pattern }) => ({
            name: `${name}.gz`,
            option: "prefix",
            prefix: config.prefix,
            pattern: `${pattern}.gz`,
          })),
        ]
      : []),
  ];
}
