import { stripVTControlCharacters } from "node:util";
import type { z } from "zod";

const MAX_LENGTH = 300;
const MAX_READ = 4096;
const MASK = "[redacted]";
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/;
const HOST_PORT = /^(localhost|[a-z\d-]+(\.[a-z\d-]+)+)(:\d{1,5})?$/i;
const CONNECTION = /^([\d.]+:\d{1,5})->([\d.]+:\d{1,5})$/;
const URL_WORD = /^(["'`(<[]*)([a-z][a-z\d+.-]{0,15}:\/\/)(.*)$/i;
const OPENING = /^["'`(<[]+/;
const CLOSING = /["'`)>\].,:;!?…]+$/;
const PUNCTUATION = /^["'`()<>[\].,:;!?…|*>•–—-]{1,3}$/;

const SHOWN_COMMANDS: ReadonlySet<string> = new Set(["target", "app", "create-package", "download-droplet"]);
const SHOWN_PATHS =
  /^\/v3\/(apps\/[0-9a-f-]{36}(\/(processes\/web(\/stats)?|droplets(\/current)?|revisions|actions\/(start|stop)))?|droplets\/[0-9a-f-]{36}|deployments|audit_events)(\?|$)/;

const PLAIN = /^(\p{Lu}?\p{Ll}{0,20}|\p{Lu}{1,14}|\p{Lu}{2,8}s|(\p{Lu}\p{Ll}{2,12}){2,5}|\d{1,5})$/u;
const NUMBERED = /^([a-z]{1,2}\d{1,2}|x509|cflinuxfs\d|\d{1,5}(ms|s|m|h|[KMGT]i?B?))$/;
const SETTING = /^["'`]*[A-Z][A-Z\d]*(_[A-Z\d]+)+["'`]*:/;
const FLAG = /^["'`(<[]*-+[a-z]/i;
const SHORT_FLAG = /^["'`(<[]*(-[a-z]|--[a-z-]{2,30})["'`)>\].,:;]*$/i;
const CREDENTIAL =
  /token|secret|pass(?!ed\b|es\b|ing\b)|pwd|(?<![a-z])pw(?![a-z])|key|cred|cookie|bearer|basic|signature|session|jwt|otp|pin\b|auth(?!ority|ori[sz]ed|enticat)/i;
const AFTER_CREDENTIAL: ReadonlySet<string> = new Set(
  "a access again and are auth authenticate back be been credentials expired failed for has have id in incorrect invalid is log logged malformed missing no not or please re-authenticate refresh rejected required revoked session the to token tokens try unknown was were".split(
    " ",
  ),
);

const HOME_DIRECTORY = /^["'`(<[]*\/(home|Users)\//;
const BEFORE_NAME: ReadonlySet<string> = new Set(["as", "user", "username"]);
const WITHIN_NAME: ReadonlySet<string> = new Set(["email", "guid", "id", "name", "with"]);
const INSTEAD_OF_NAME: ReadonlySet<string> = new Set(
  "a an and are does expected has have in is it no not of or the there this to was were".split(" "),
);

/**
 * Whether what cf says about a failed call with `args` may reach the terminal: only for the calls listed here, whose
 * output names neither the environment of the app nor a credential. A `cf curl` counts by its path and never with a
 * request body, so a call of a new path shows nothing until its path is added.
 */
export function mayShowComplaint(args: readonly string[]): boolean {
  const [command = "", path = ""] = args;
  if (command === "curl") return !args.includes("-d") && SHOWN_PATHS.test(path);
  return SHOWN_COMMANDS.has(command);
}

const coreOf = (word: string): string =>
  word
    .replace(OPENING, "")
    .replace(CLOSING, "")
    .replace(/(\p{L})['’](t|s|re|ve|ll|d)$/u, "$1");

function isPlain(core: string): boolean {
  let numbered = 0;
  const isName = (name: string): boolean =>
    name.length < 32 &&
    name.split(/[-_]/).every((part) => PLAIN.test(part) || (NUMBERED.test(part) && ++numbered === 1));
  return core
    .split("/")
    .every((segment) => GUID.test(segment) || (segment.length <= 100 && segment.split(".").every(isName)));
}

const isShown = (word: string): boolean => {
  const core = coreOf(word);
  if (core === "") return PUNCTUATION.test(word);
  if (word.length > 200) return false;
  const ends = CONNECTION.exec(core)?.slice(1);
  return (
    TIME.test(core) ||
    isPlain(core) ||
    (ends !== undefined && ends.every((end) => HOST_PORT.test(end))) ||
    (HOST_PORT.test(core) && isPlain(core.replace(/:\d+$/, "")))
  );
};

interface Shown {
  text: string;
  last: boolean;
}

const hidden = (last: boolean): Shown => ({ text: MASK, last });

function shownUrl(opening: string, scheme: string, rest: string): Shown {
  const closing = /["'`)>\].,:;]*$/.exec(rest)?.[0] ?? "";
  const address = rest.slice(0, rest.length - closing.length);
  const query = address.search(/[?#]/);
  const place = query < 0 ? address : address.slice(0, query);
  const at = address.lastIndexOf("@");
  const [host = "", ...path] = (at < 0 ? place : address.slice(at + 1)).split("/");
  if (!HOST_PORT.test(host) || !isPlain(host.replace(/:\d+$/, ""))) return hidden(true);
  const user = at < 0 ? "" : `${MASK}@`;
  const shownPath = at < 0 && path.length > 0 ? `/${isPlain(path.join("/")) ? path.join("/") : MASK}` : "";
  const open = !/["'`]/.test(closing);
  return {
    text: `${opening}${scheme}${user}${host}${shownPath}${query < 0 ? "" : `?${MASK}`}${closing}`,
    last: open && (query >= 0 || at >= 0),
  };
}

function shownWord(word: string): Shown {
  if (/^["'`]*-{3}/.test(word)) return hidden(true);
  if (HOME_DIRECTORY.test(word)) return hidden(false);
  const url = URL_WORD.exec(word);
  if (url !== null) return shownUrl(url[1] ?? "", url[2] ?? "", url[3] ?? "");
  const equals = word.indexOf("=");
  if (equals >= 0)
    return equals > 0 && isShown(word.slice(0, equals))
      ? { text: `${word.slice(0, equals)}=`, last: true }
      : hidden(true);
  if (/[{}\\]/.test(word)) return hidden(true);
  if (FLAG.test(word)) return SHORT_FLAG.test(word) ? { text: word, last: true } : hidden(true);
  const named = SETTING.test(word) || /["'`]:/.test(word) || (word.includes(":") && CREDENTIAL.test(word));
  if (named)
    return /:$/.test(word) && (isShown(word) || SETTING.test(word)) ? { text: word, last: true } : hidden(true);
  return isShown(word) ? { text: word, last: false } : hidden(false);
}

type NameState = "none" | "expected" | { quote: string };

function isPersonName(state: NameState, core: string): boolean {
  if (state !== "expected") return state !== "none";
  return !BEFORE_NAME.has(core) && !WITHIN_NAME.has(core) && !INSTEAD_OF_NAME.has(core);
}

function nameStateAfter(state: NameState, word: string, core: string): NameState {
  if (!isPersonName(state, core))
    return BEFORE_NAME.has(core) || (state === "expected" && WITHIN_NAME.has(core)) ? "expected" : "none";
  if (typeof state === "object") return word.includes(state.quote) ? "none" : state;
  const opened = /^[(<[]*(["'`])/.exec(word);
  return opened === null || word.includes(opened[1] ?? "", opened[0].length) ? "none" : { quote: opened[1] ?? "" };
}

/**
 * `text` as one line of at most 300 characters in which only known forms stand: plain words, short numbers, guids,
 * times, host names with a port, and URLs without user, query and fragment; every other word reads `[redacted]`.
 * Nothing more is shown after an assignment, a flag, JSON, the name of a variable or a credential with a colon, or an
 * unfinished URL, since a value can go on over several words; after any other word that names a credential, the line
 * goes on only with words that say what became of it, such as `expired`. The name after `as`, `user` or `username`, up
 * to its closing quote, and a path in a home directory are masked, since they name a person. A secret that has one of the
 * shown forms and no such sign before it is masked only by `redact`, which gets the whole text first, so neither the
 * bound of 4096 characters that are read nor the end of the line leaves the start of one. Undefined when nothing is left.
 */
export function shownComplaint(text: string, redact: (text: string) => string = (whole) => whole): string | undefined {
  const known = redact(text);
  const words = redact(stripVTControlCharacters(known.slice(0, MAX_READ))).split(/\s+/);
  if (known.length > MAX_READ) words.pop();
  const shown: string[] = [];
  const mask = (): void => void (shown.at(-1)?.endsWith(MASK) === true || shown.push(MASK));
  let guarded = false;
  let name: NameState = "none";
  for (const [index, word] of words.entries()) {
    if (word === "") continue;
    const core = coreOf(word).toLowerCase();
    const { text: form, last } = guarded && !AFTER_CREDENTIAL.has(core) ? hidden(true) : shownWord(word);
    const line = isPersonName(name, core) ? MASK : form;
    name = nameStateAfter(name, word, core);
    if (line === MASK) mask();
    else shown.push(line);
    if (last) {
      if (line.endsWith("=")) shown.push(`${shown.pop() ?? ""}${MASK}`);
      else if (words.slice(index + 1).some((next) => next !== "")) mask();
      break;
    }
    guarded ||= !URL_WORD.test(word) && CREDENTIAL.test(word);
  }
  const line = shown.join(" ");
  if (line === "") return undefined;
  return line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH - 1)}…` : line;
}

/** Where a document differs from its schema: the first three findings by path, without the values found there. */
export function schemaFindings(error: z.ZodError): string {
  const found = error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "the document"}: ${issue.message}`);
  const more = error.issues.length - found.length;
  return `${found.join("; ")}${more > 0 ? ` and ${more} more` : ""}`;
}
