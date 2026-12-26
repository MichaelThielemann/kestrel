import type { CorrectedValue, CorrectionChange } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { fileNameOf, isLongerThan, LENGTH_LIMITS } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { NEUTRAL_EXTENSION, publicFormOf } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { controlCharactersIn, removedCharacters, withoutControlCharacters } from "@michaelthielemann/kestrel-contracts/helpers/text-characters";
import { extensionIn } from "./extensions.ts";
import { capName } from "./nameLength.ts";
import { transliterate } from "./transliterate.ts";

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

const losesLetters = (filename: string): boolean => /[^\P{L}A-Za-z]|[^\P{N}0-9]/u.test(transliterate(fileNameOf(filename)));

function corrected(sent: string, uncut: string, stored: string): CorrectedValue {
  const removed = removedCharacters(controlCharactersIn(sent));
  const changes: CorrectionChange[] = [];
  if (removed.length > 0) changes.push("control-characters");
  if (uncut !== withoutControlCharacters(sent)) changes.push("address-form");
  if (stored !== uncut || losesLetters(sent)) changes.push("shortened");
  return { value: stored, changes, ...(removed.length === 0 ? {} : { removed }) };
}

/** The `filename` a rename stores: its letters spelled in ASCII, every other character but `.`, `_` and `-` as `-`, cut in front of its extension to 200 bytes. */
export function safeName(filename: string): string {
  return formed(filename, capName);
}

/** The upload-time name for a file, which is the last segment of its key and of its public URL: the uploaded name reduced by `safeName`, without the extension `extensionIn` finds when the file is published as its own type, with every remaining `.` turned into `-`, and then `.` plus the extension `publicFormOf(contentType, svgSanitized)` gives (`bin` for an unlisted type or an unsanitised SVG). So the name carries exactly one extension, and it always follows the type the file is published as, never the uploaded name. */
export function nameFor(filename: string, contentType: string, svgSanitized = false): string {
  return formedFor(filename, contentType, svgSanitized, capName);
}

/** {@link safeName} of `filename`, with each way it differs from `filename`. */
export function correctFileName(filename: string): CorrectedValue {
  return corrected(filename, formed(filename, whole), safeName(filename));
}

/** {@link nameFor} of an uploaded file, with each way it differs from `filename`. */
export function correctUploadName(filename: string, contentType: string, svgSanitized = false): CorrectedValue {
  return corrected(filename, formedFor(filename, contentType, svgSanitized, whole), nameFor(filename, contentType, svgSanitized));
}

/**
 * How a rename judges the length of `filename`: `counted` is the part that counts, without the folders before it and
 * without its control characters, and `tooLong` says that a rename refuses it. `held`, the name the file has, passes.
 */
export function judgeFileName(filename: string, held?: string): { counted: string; tooLong: boolean } {
  const counted = withoutControlCharacters(fileNameOf(filename));
  return { counted, tooLong: counted !== held && isLongerThan(counted, LENGTH_LIMITS.fileName) };
}
