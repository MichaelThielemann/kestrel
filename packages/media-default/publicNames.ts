import { extname } from "node:path";
import { NEUTRAL_EXTENSION, NEUTRAL_TYPE, publicFormOf } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import type { Config, MediaItem } from "./impl.ts";
import { capName } from "./nameLength.ts";

/**
 * The name and `Content-Type` a stored file is published with — the last segment of its public URL and
 * of its public copy, and the type every host, `media.serve` and `media.download` send. The name is the
 * last segment of its key, which never changes: a name stored as `.bin` stays `.bin` and is published as
 * `application/octet-stream`, even once `EXTENSION_BY_TYPE` lists its type, so the name and the
 * type always agree for a static host that types by extension. A name that ends in the extension of
 * `publicFormOf(contentType, svgSanitized)` is published with that type. Any other name — an SVG that
 * did not pass `sanitize.svg`, a stored type that is not one media type — is demoted: every `.` turned
 * into `-`, plus `.bin`, published as `application/octet-stream`.
 */
export function publishedFileOf(item: Pick<MediaItem, "key" | "contentType"> & { svgSanitized?: boolean | null }): {
  name: string;
  contentType: string;
} {
  const name = urlNameOf(item.key);
  const extension = extname(name).slice(1);
  if (extension === NEUTRAL_EXTENSION) return { name, contentType: NEUTRAL_TYPE };
  const form = publicFormOf(item.contentType, item.svgSanitized === true);
  if (extension === form.extension) return { name, contentType: form.contentType };
  return { name: capName(`${name.replace(/\./g, "-")}.${NEUTRAL_EXTENSION}`), contentType: NEUTRAL_TYPE };
}

/** The last path segment of a blob key: for `<prefix><id>/<name>` this is the upload-time `<name>`. */
export function urlNameOf(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

/** The `<id>` of a key of the form `<prefix><id>/<name>`, or `null` for a key of another form. */
export function canonicalIdOf(key: string, prefix: string): string | null {
  if (!key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1 || rest.includes("/", slash + 1)) return null;
  return rest.slice(0, slash);
}

export function isCanonicalKey(key: string, id: string, prefix: string): boolean {
  return canonicalIdOf(key, prefix) === id;
}

/** `<publicCopy.prefix><publicPath without its leading "/">/`: the root under which the public copy of every original lives. */
export function publicTreeOf(config: Pick<Config, "publicPath" | "publicCopy">): string {
  return `${config.publicCopy?.prefix ?? ""}${config.publicPath.slice(1)}/`;
}

/** The public URL of a file, `name` percent-encoded. */
export function publicUrlOf(config: Pick<Config, "publicPath">, id: string, name: string): string {
  return `${config.publicPath}/${id}/${encodeURIComponent(name)}`;
}

export function copyKeyOf(config: Pick<Config, "publicPath" | "publicCopy">, id: string, name: string): string {
  return `${publicTreeOf(config)}${id}/${name}`;
}
