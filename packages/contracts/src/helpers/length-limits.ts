import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { failure, type KestrelError } from "../errors.ts";
import { textLength } from "./field-bounds.ts";

/**
 * The most characters a value of a kind may have, on every way that writes one, counted by {@link textLength}. A name
 * or a folder is judged in the form it is stored in, after `helpers/identifiers` has corrected it. The bound of a page's
 * address is `SLUG_MAX_LENGTH` of `helpers/content-schema`.
 */
export const LENGTH_LIMITS = {
  /** The name of an account. */
  accountName: 200,
  /** The name of a role an account holds. */
  roleName: 200,
  /** The whole path of a media folder, its slashes included. */
  mediaFolder: 1024,
  /** The name of a file, without a folder before it. */
  fileName: 255,
  /** The tool or the model a text or a file was made with. */
  aiTool: 200,
  /** The alternative text, the title or the description of a file. */
  mediaText: 2000,
  /** The name an editor gives a version. */
  versionName: 200,
  /** A code that proves a sign-in or a set-up. */
  oneTimeCode: 64,
  /** A checksum of a file, as hexadecimal digits. */
  checksum: 64,
} as const;

/**
 * The most characters of the name or the email address a sign-in takes. It bounds the request and is no rule for names:
 * an account stored under a name longer than `LENGTH_LIMITS.accountName` still signs in.
 */
export const SIGN_IN_NAME_MAX_LENGTH = 320;

/**
 * The annotation of a text whose length the step judges and the schema does not, because the text is corrected first:
 * the most characters of the corrected form. What is sent may be longer.
 */
export const MAX_LENGTH_KEYWORD = "x-kestrel-max-length";

/** Declares a text the step judges by `limit` once it is corrected, see {@link MAX_LENGTH_KEYWORD}. */
export function textOfAtMost(limit: number): JsonSchema {
  return { type: "string", [MAX_LENGTH_KEYWORD]: limit };
}

/** Whether `text` has more than `limit` characters, as {@link textLength} counts them. */
export function isLongerThan(text: string, limit: number): boolean {
  return text.length > limit && (text.length > 2 * limit || textLength(text) > limit);
}

/** The name `filename` gives a file, without the folders a browser or a path puts before it: what `LENGTH_LIMITS.fileName` is judged on. */
export function fileNameOf(filename: string): string {
  return filename.slice(Math.max(filename.lastIndexOf("/"), filename.lastIndexOf("\\")) + 1);
}

/** What is wrong with a value over its limit, to be put behind its name: `has <n> characters, more than the <limit> allowed`. */
export function tooLongSentence(text: string, limit: number): string {
  return `has ${textLength(text)} characters, more than the ${limit} allowed`;
}

/**
 * The refusal of a value that {@link isLongerThan} its limit: `details` has `reason` `too-long`, the `field` of the body
 * and the `limit`. `where` is the module that refuses, such as `media/default`.
 */
export function tooLong(where: string, field: string, text: string, limit: number): KestrelError<"VALIDATION"> {
  return failure("VALIDATION", `${where}: ${field} ${tooLongSentence(text, limit)}`, {
    details: { reason: "too-long", field, limit },
    hint: `shorten it to at most ${limit} characters`,
  });
}
