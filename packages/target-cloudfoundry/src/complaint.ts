import { stripVTControlCharacters } from "node:util";
import type { z } from "zod";

const MAX_LENGTH = 300;
const MASK = "[redacted]";
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SHOWN_COMMANDS: ReadonlySet<string> = new Set(["target", "app", "create-package", "download-droplet"]);
const VARIABLES_PATH = /\/(env|environment_variables)(\/|\?|$)/;

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [^-]*-----.*?(-----END [^-]*-----|$)/g, MASK],
  [/\b(bearer|basic)\s+\S+/gi, `$1 ${MASK}`],
  [/\beyJ[\w-]+(\.[\w-]*)+/g, MASK],
  [/(\b[a-z][a-z\d+.-]*:\/\/)\S*@/gi, `$1${MASK}@`],
  [/(["']?[\w.-]*(?:token|secret|password|passphrase|passwd|passcode|pwd|key|credential|cookie|auth)[\w.-]*["']?\s*:\s*)("[^"]*"?|'[^']*'?|\S+)/gi, `$1${MASK}`],
  [/([\w.-]+["']?\s*=\s*)("[^"]*"?|'[^']*'?|\S+)/g, `$1${MASK}`],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, MASK],
];
const LONG_WORD = /[\w+=-]{32,}/g;

/**
 * Whether what cf says about a failed call with `args` may reach the terminal: only for the calls whose output names
 * neither the environment of the app nor a credential. A call that sends a request body, reads variables, applies a
 * manifest, stages a package or prints logs never qualifies.
 */
export function mayShowComplaint(args: readonly string[]): boolean {
  const [command = "", path = ""] = args;
  if (command === "curl") return !args.includes("-d") && !VARIABLES_PATH.test(path);
  return SHOWN_COMMANDS.has(command);
}

/**
 * `text` as one line of at most 300 characters without credentials and e-mail addresses: tokens, private keys, the value of every
 * `key=value` and of every key named like a credential, the user part of a URL, every e-mail address, and any other word of 32 characters
 * or more that is no guid are masked before the line is cut. Undefined when nothing is left.
 */
export function shownComplaint(text: string): string | undefined {
  let line = stripVTControlCharacters(text).replaceAll(/\s+/g, " ").trim();
  for (const [pattern, mask] of RULES) line = line.replaceAll(pattern, mask);
  line = line.replaceAll(LONG_WORD, (word) => (GUID.test(word) ? word : MASK));
  if (line === "") return undefined;
  return line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH - 1)}…` : line;
}

/** Where a document differs from its schema: the first three findings by path, without the values found there. */
export function schemaFindings(error: z.ZodError): string {
  const found = error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "the document"}: ${issue.message}`);
  const more = error.issues.length - found.length;
  return `${found.join("; ")}${more > 0 ? ` and ${more} more` : ""}`;
}
