import { publicTreeOf } from "./publicNames.ts";
import type { Config } from "./types.ts";

/** A part of the blob store the module writes, by the prefix of its keys, and what the files there are to a backup. */
export interface BlobArea {
  prefix: string;
  /** `originals`: the uploaded files, which nothing can write again. `delivery`: files of the public site. */
  role: "originals" | "delivery";
}

export function areasOf(config: Pick<Config, "prefix" | "publicPath" | "publicCopy">): BlobArea[] {
  return [
    { prefix: config.prefix, role: "originals" },
    ...(config.publicCopy === undefined ? [] : [{ prefix: publicTreeOf(config), role: "delivery" as const }]),
  ];
}
