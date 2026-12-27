import type { ErrorObject } from "ajv/dist/2020.js";
import type { ErrorList } from "./errorList.ts";
import type { Problem } from "@michaelthielemann/kestrel-contracts/validate";

/** The most problems, and the most unknown properties, a refusal lists. */
export const LISTED = 100;

const READ = 4_000_000;

const NAME_SHOWN = 80;
const MESSAGE_SHOWN = 300;

function cutInTheMiddle(text: string, most: number): string {
  return text.length <= most ? text : `${text.slice(0, most / 2)}…${text.slice(-most / 2)}`;
}

const shortPlace = (place: string): string =>
  place.length <= NAME_SHOWN
    ? place
    : place
        .split("/")
        .map((name) => cutInTheMiddle(name, NAME_SHOWN))
        .join("/");

/** `problems` and `unknownProperties` with every long name and message cut in the middle, as an answer lists them. */
export function answerable<U extends { path: string; property: string }>({
  problems,
  unknownProperties,
}: {
  problems: readonly Problem[];
  unknownProperties: readonly U[];
}): { problems: Problem[]; unknownProperties: Array<{ path: string; property: string }> } {
  return {
    problems: problems.map(({ path, message }) => ({
      path: shortPlace(path),
      message: cutInTheMiddle(message, MESSAGE_SHOWN),
    })),
    unknownProperties: unknownProperties.map(({ path, property }) => ({
      path: shortPlace(path),
      property: cutInTheMiddle(property, NAME_SHOWN),
    })),
  };
}

function reportsNothing(e: ErrorObject): boolean {
  if (e.keyword === "oneOf") return !Array.isArray((e.params as { passingSchemas?: unknown }).passingSchemas);
  return e.keyword === "anyOf" || e.keyword === "if";
}

function messageOf(e: ErrorObject): string {
  if (e.keyword === "oneOf") return "does not match the schema: more than one alternative of oneOf matches";
  if (e.keyword === "discriminator")
    return `unknown type ${JSON.stringify((e.params as { tagValue?: unknown }).tagValue)}`;
  if (e.keyword === "additionalProperties")
    return `unexpected property "${String((e.params as { additionalProperty?: string }).additionalProperty)}"`;
  return e.message ?? e.keyword;
}

/**
 * What a refusal says about `errors`: at most `listed` problems, the number of all of them as `total` where that is more,
 * those of the whole value before any others and never only a part of those of one place that fits. The reading stops
 * after some million characters of places and messages, but for the problems of the whole value, because a long name makes
 * the place of every problem below it long, and comparing places of more than 16,383 characters takes time with the square
 * of their number. Then, and where `errors` left some out, `total` counts what was read and `atLeast` is set.
 */
export function format(
  errors: ErrorList,
  listed: number = LISTED,
): { problems: Problem[]; total?: number; atLeast?: true } {
  const out: (Problem & { nullBranch: boolean })[] = [];
  const seen = new Set<string>();
  let read = 0;
  let isCut = errors.isCut;
  for (const e of errors.held()) {
    if (reportsNothing(e)) continue;
    if (read > READ) {
      isCut = true;
      if (e.instancePath !== "") continue;
    }
    const place = e.keyword === "discriminator" ? `${e.instancePath}/type` : e.instancePath;
    const problem = { path: place === "" ? "/" : place, message: messageOf(e) };
    read += problem.path.length + problem.message.length;
    const key = `${problem.path}|${problem.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...problem, nullBranch: e.keyword === "type" && (e.params as { type?: unknown }).type === "null" });
  }
  const above = placesAbove(out);
  const problems = out
    .filter((p) => !p.nullBranch || !above.has(p.path))
    .map(({ path, message }) => ({ path, message }));
  if (problems.length === 0)
    return {
      problems: [{ path: "/", message: "does not match the schema: cause unknown; compare the value with the schema" }],
    };
  if (!isCut && problems.length <= listed) return { problems };
  return {
    problems: problems.length > listed ? first(problems, listed) : problems,
    total: problems.length,
    ...(isCut ? { atLeast: true as const } : {}),
  };
}

function placesAbove(problems: readonly Problem[]): Set<string> {
  const above = new Set<string>();
  for (const { path } of problems) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const place = path.slice(0, end);
      if (above.has(place)) break;
      above.add(place);
    }
  }
  return above;
}

function first(problems: readonly Problem[], listed: number): Problem[] {
  const places = new Map<string, Problem[]>();
  for (const problem of problems) {
    const at = places.get(problem.path);
    if (at === undefined) places.set(problem.path, [problem]);
    else at.push(problem);
  }
  const whole = places.get("/") ?? [];
  places.delete("/");
  const kept = new Set<Problem>();
  for (const group of [whole, ...places.values()]) {
    if (kept.size + group.length > listed) {
      if (kept.size === 0) for (const problem of group.slice(0, listed)) kept.add(problem);
      break;
    }
    for (const problem of group) kept.add(problem);
  }
  return problems.filter((problem) => kept.has(problem));
}
