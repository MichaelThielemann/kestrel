import { gzip } from "node:zlib";
import { promisify } from "node:util";

const gzipAsync = promisify(gzip);
const TEXT_TYPE =
  /^(?:text\/|application\/(?:javascript|json|xml|xhtml\+xml)(?:$|;)|application\/[^;\s]+\+(?:json|xml)(?:$|;)|image\/svg\+xml(?:$|;))/i;

/** The key of the precompressed copy of `key`. */
export function copyKeyOf(key: string): string {
  return `${key}.gz`;
}

/** Whether a file of this content type gets a precompressed copy: text, JSON, XML, JavaScript and SVG, never media. */
export function isCompressible(contentType: string): boolean {
  return TEXT_TYPE.test(contentType.trim());
}

/** The gzip encoding of `data`, which a server with `gzip_static` serves in place of compressing the file per request. */
export async function gzipBytes(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await gzipAsync(data));
}
