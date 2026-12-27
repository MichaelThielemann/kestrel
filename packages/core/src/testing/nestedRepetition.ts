interface Quantifier {
  min: number;
  max: number;
}

interface Term {
  start: number;
  end: number;
  atomEnd: number;
  quantifier: Quantifier;
  alternatives?: Term[][];
}

const ONCE: Quantifier = { min: 1, max: 1 };
const PUNCTUATION_LITERAL = /^(?:[^\\^$.*+?()[\]{}|]|\\[^A-Za-z0-9])$/;

function quantifierAt(source: string, at: number): { quantifier: Quantifier; end: number } {
  const match = /^(?:[*+?]|\{(\d+)(,(\d*))?\})\??/.exec(source.slice(at));
  if (match === null) return { quantifier: ONCE, end: at };
  const [text, min, comma, max] = match;
  const end = at + text.length;
  if (text.startsWith("*")) return { quantifier: { min: 0, max: Infinity }, end };
  if (text.startsWith("+")) return { quantifier: { min: 1, max: Infinity }, end };
  if (text.startsWith("?")) return { quantifier: { min: 0, max: 1 }, end };
  return {
    quantifier: { min: Number(min), max: comma === undefined ? Number(min) : max ? Number(max) : Infinity },
    end,
  };
}

function escapeEnd(source: string, at: number): number {
  return at + /^\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|c[A-Za-z]|k<[^>]*>|[^])/.exec(source.slice(at))![0].length;
}

function classEnd(source: string, at: number): number {
  let i = at + 1;
  while (i < source.length && source[i] !== "]") i += source[i] === "\\" ? 2 : 1;
  return i + 1;
}

function parse(source: string, from: number): { alternatives: Term[][]; end: number } {
  const alternatives: Term[][] = [[]];
  let i = from;
  while (i < source.length && source[i] !== ")") {
    if (source[i] === "|") {
      alternatives.push([]);
      i += 1;
      continue;
    }
    const start = i;
    let group: Term[][] | undefined;
    if (source[i] === "(") {
      const opening = /^\((?:\?(?:[:=!]|<[=!]|<[^>]*>))?/.exec(source.slice(i))![0];
      const inner = parse(source, i + opening.length);
      group = inner.alternatives;
      i = inner.end + 1;
    } else if (source[i] === "[") i = classEnd(source, i);
    else i = source[i] === "\\" ? escapeEnd(source, i) : i + 1;
    const atomEnd = i;
    const { quantifier, end } = quantifierAt(source, i);
    alternatives[alternatives.length - 1]!.push({
      start,
      end,
      atomEnd,
      quantifier,
      ...(group !== undefined && { alternatives: group }),
    });
    i = end;
  }
  return { alternatives, end: i };
}

const varies = ({ min, max }: Quantifier): boolean => min !== max;

function varying(alternatives: Term[][]): Term[] {
  return alternatives
    .flat()
    .flatMap((term) => [...(varies(term.quantifier) ? [term] : []), ...varying(term.alternatives ?? [])]);
}

function separated(source: string, alternatives: Term[][]): boolean {
  const [body, ...others] = alternatives;
  const first = body?.[0];
  if (body === undefined || others.length > 0 || first === undefined || first.quantifier !== ONCE) return false;
  const separator = source.slice(first.start, first.end);
  const [repeated, ...more] = varying(alternatives);
  if (repeated === undefined || more.length > 0 || !body.includes(repeated) || repeated.alternatives !== undefined)
    return false;
  const atom = source.slice(repeated.start, repeated.atomEnd);
  return (
    PUNCTUATION_LITERAL.test(separator) &&
    !/^\\[1-9k]/.test(atom) &&
    !new RegExp(`^(?:${atom})$`).test(separator.slice(-1))
  );
}

function search(source: string, alternatives: Term[][]): string | undefined {
  for (const term of alternatives.flat()) {
    if (term.alternatives === undefined) continue;
    if (term.quantifier.max > 1 && varying(term.alternatives).length > 0 && !separated(source, term.alternatives))
      return source.slice(term.start, term.end);
    const inner = search(source, term.alternatives);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/**
 * A hint for a test, not a proof: `undefined` does not say that a pattern is fast, since repeated alternatives that
 * overlap, such as `^(a|aa)+$`, are not found, and some harmless groups are reported, such as `([a-z]+-)*`.
 *
 * Returns the source of the first group of the regular expression `pattern` that repeats and holds a part of variable length,
 * such as `(a+)+`, which can take exponential time on a text that does not match; `undefined` when there is none. A
 * group of one part of variable length behind a literal separator that part does not match, such as `(?:-[a-z]+)*`,
 * is not reported. `pattern` is a valid regular expression without flags, as in a step declaration.
 */
export function findNestedRepetition(pattern: string): string | undefined {
  return search(pattern, parse(pattern, 0).alternatives);
}
