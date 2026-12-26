import { extname } from "node:path";
import { fileNameOf } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { NEUTRAL_EXTENSION, NEUTRAL_TYPE, publicFormOf } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { extensionIn } from "./extensions.ts";
import type { Config, MediaItem } from "./impl.ts";
import { transliterate } from "./transliterate.ts";

const MAX_NAME_BYTES = 200;

function capName(name: string): string {
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
  const ext = extensionIn(name);
  const budget = MAX_NAME_BYTES - Buffer.byteLength(ext);
  const stem = ext === "" ? name : name.slice(0, -ext.length);
  return Buffer.from(stem).subarray(0, budget).toString("latin1") + ext;
}

/** `<stem>-<attempt>.<ext>`, kept within the name length limit. */
export function suffixedName(filename: string, attempt: number): string {
  const ext = extensionIn(filename);
  const stem = ext === "" ? filename : filename.slice(0, -ext.length);
  const tail = `-${attempt}${ext}`;
  const budget = MAX_NAME_BYTES - Buffer.byteLength(tail);
  return `${Buffer.from(stem).subarray(0, Math.max(budget, 1)).toString("latin1")}${tail}`;
}

type Cap = (name: string) => string;
const whole: Cap = (name) => name;

function formed(filename: string, cap: Cap): string {
  const cleaned = transliterate(fileNameOf(filename)).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "");
  return cap(cleaned === "" ? "file" : cleaned).replace(/\.meta\.json$/i, "-meta.json");
}

function formedFor(filename: string, contentType: string, svgSanitized: boolean, cap: Cap): string {
  const base = formed(filename, cap);
  const { extension } = publicFormOf(contentType, svgSanitized);
  const uploadedExt = extensionIn(base);
  const stem = (extension !== NEUTRAL_EXTENSION && uploadedExt !== "" ? base.slice(0, -uploadedExt.length) : base).replace(/\./g, "-").replace(/^-+|-+$/g, "");
  return cap(`${stem === "" ? "file" : stem}.${extension}`);
}

export function safeName(filename: string): string {
  return formed(filename, capName);
}

/** The upload-time name for a file, which is the last segment of its key and of its public URL: the uploaded name reduced by `safeName`, without the extension `extensionIn` finds when the file is published as its own type, with every remaining `.` turned into `-`, and then `.` plus the extension `publicFormOf(contentType, svgSanitized)` gives (`bin` for an unlisted type or an unsanitised SVG). So the name carries exactly one extension, and it always follows the type the file is published as, never the uploaded name. */
export function nameFor(filename: string, contentType: string, svgSanitized = false): string {
  return formedFor(filename, contentType, svgSanitized, capName);
}

/** Whether `filename` has a letter or a digit that has no ASCII form, so that its stored name is without it. */
export function losesLetters(filename: string): boolean {
  return /[^\P{L}A-Za-z]|[^\P{N}0-9]/u.test(transliterate(fileNameOf(filename)));
}

/** `safeName` without its limit of bytes. */
export function uncutName(filename: string): string {
  return formed(filename, whole);
}

/** `nameFor` without its limit of bytes. */
export function uncutNameFor(filename: string, contentType: string, svgSanitized: boolean): string {
  return formedFor(filename, contentType, svgSanitized, whole);
}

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
export function publishedFileOf(item: Pick<MediaItem, "key" | "contentType"> & { svgSanitized?: boolean | null }): { name: string; contentType: string } {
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

export function publicUrlOf(config: Pick<Config, "publicPath">, id: string, name: string): string {
  return `${config.publicPath}/${id}/${name}`;
}

export function copyKeyOf(config: Pick<Config, "publicPath" | "publicCopy">, id: string, name: string): string {
  return `${publicTreeOf(config)}${id}/${name}`;
}
