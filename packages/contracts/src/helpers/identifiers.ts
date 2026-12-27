import { controlCharactersIn, removedCharacters, withoutControlCharacters } from "./text-characters.ts";

/** What a correction can change in a value, in the order a corrected value lists them. */
export const CORRECTION_CHANGES = [
  "edge-white-space",
  "control-characters",
  "unicode-form",
  "address-form",
  "shortened",
  "disallowed-markup",
] as const;

/**
 * `edge-white-space`: white space at the start or the end was removed, in a folder name at the edges of each part.
 * `control-characters`: characters that show nothing were removed, wherever they stood. `unicode-form`: the letters
 * were put in Unicode NFC. `address-form`: a slash was added at the start or removed at the end of an address inside
 * the site, an empty part of a folder name was removed, the `#` in front of an anchor was removed, or a file name was put
 * in the form its address takes.
 * `shortened`: a part of a file name is lost, because it was cut off in front of the extension.
 * `disallowed-markup`: cleaning took an element, an attribute or an address out of HTML or SVG.
 */
export type CorrectionChange = (typeof CORRECTION_CHANGES)[number];

/** A value in the form it is stored in. */
export interface CorrectedValue {
  /** Empty when nothing was left; correcting it again changes nothing. */
  value: string;
  /** What was changed, each once, in the order of {@link CORRECTION_CHANGES}; empty when `value` is what was given. */
  changes: CorrectionChange[];
  /** The control characters that were removed, as {@link removedCharacters} names them; there when `changes` holds `control-characters`. */
  removed?: string[];
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const SLASHES_ONLY = /^[\s/]+$/;

function corrected(given: string, value: string, found: ReadonlySet<CorrectionChange>): CorrectedValue {
  const changes = CORRECTION_CHANGES.filter((change) => found.has(change));
  return found.has("control-characters")
    ? { value, changes, removed: removedCharacters(controlCharactersIn(given)) }
    : { value, changes };
}

function endOfAddress(address: string): number {
  let end = address.length;
  while (end > 1 && /[\s/]/.test(address.charAt(end - 1))) end -= 1;
  return end;
}

/**
 * The name of a user or a role: without control characters, in Unicode NFC and without white space at its edges.
 * Letter case and white space inside stay.
 */
export function correctName(name: string): CorrectedValue {
  const found = new Set<CorrectionChange>();
  const printable = withoutControlCharacters(name);
  if (printable !== name) found.add("control-characters");
  const composed = printable.normalize("NFC");
  if (composed !== printable) found.add("unicode-form");
  const value = composed.trim();
  if (value !== composed) found.add("edge-white-space");
  return corrected(name, value, found);
}

/**
 * The address `from` or `to` of a redirect: without control characters and without white space at its edges. An
 * address inside the site gets its leading slash, and a `from` loses the slashes at its end; `/` stays. An address
 * that starts with `//`, names a scheme or consists of slashes and white space only, other than `/`, keeps its form, so
 * that a check after the correction sees it as it is.
 * Letters keep their Unicode form and their case, because an address has to match what is requested.
 */
export function correctRedirectAddress(address: string, part: "from" | "to"): CorrectedValue {
  const found = new Set<CorrectionChange>();
  const printable = withoutControlCharacters(address);
  if (printable !== address) found.add("control-characters");
  let value = printable.trim();
  if (value !== printable) found.add("edge-white-space");
  if (value === "" || value.startsWith("//") || SCHEME.test(value) || (value !== "/" && SLASHES_ONLY.test(value)))
    return corrected(address, value, found);
  if (!value.startsWith("/")) {
    value = `/${value}`;
    found.add("address-form");
  }
  const end = part === "from" ? endOfAddress(value) : value.length;
  if (end < value.length) {
    found.add("address-form");
    if (/\s/.test(value.slice(end))) found.add("edge-white-space");
    value = value.slice(0, end);
  }
  return corrected(address, value, found);
}

/**
 * The name of a folder, its parts separated by `/`: without control characters, without white space at the edges of a
 * part and without empty parts, such as the one a slash at the start leaves.
 */
export function correctFolder(folder: string): CorrectedValue {
  const found = new Set<CorrectionChange>();
  const printable = withoutControlCharacters(folder);
  if (printable !== folder) found.add("control-characters");
  const trimmed = printable.split("/").map((part) => part.trim());
  if (trimmed.join("/") !== printable) found.add("edge-white-space");
  const value = trimmed.filter((part) => part !== "").join("/");
  if (value !== trimmed.join("/")) found.add("address-form");
  return corrected(folder, value, found);
}

/** The parts of the address of a link a schema can name with `x-kestrel-address`. */
export const LINK_ADDRESS_PARTS = ["url", "email", "tel", "hash"] as const;

/** A part of the address of a link: the address of a page, an e-mail address, a phone number or an anchor. */
export type LinkAddressPart = (typeof LINK_ADDRESS_PARTS)[number];

/**
 * A part of the address of a link: without control characters, wherever they stand, and without white space at its
 * edges. An anchor also loses the `#` at its start. Everything else stays as it was typed, such as letter case, the
 * Unicode form and white space inside.
 */
export function correctLinkAddress(address: string, part: LinkAddressPart): CorrectedValue {
  const found = new Set<CorrectionChange>();
  const printable = withoutControlCharacters(address);
  if (printable !== address) found.add("control-characters");
  let value = printable.trim();
  if (value !== printable) found.add("edge-white-space");
  if (part === "hash" && value.startsWith("#")) {
    const anchor = value.replace(/^[#\s]+/, "");
    found.add("address-form");
    if (/\s/.test(value.slice(0, value.length - anchor.length))) found.add("edge-white-space");
    value = anchor;
  }
  return corrected(address, value, found);
}
