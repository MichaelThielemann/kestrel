const MAX_DEPTH = 64;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** The outcome of reading untrusted JSON text. */
export type JsonRead = { ok: true; value: unknown } | { ok: false; message: string };

function depthProblem(text: string): string | null {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    if (inString) {
      if (char === 0x5c) i++;
      else if (char === 0x22) inString = false;
      continue;
    }
    if (char === 0x22) inString = true;
    else if (char === 0x7b || char === 0x5b) {
      depth++;
      if (depth > MAX_DEPTH) return `nested deeper than ${MAX_DEPTH} levels`;
    } else if (char === 0x7d || char === 0x5d) depth--;
  }
  return null;
}

/** Parses untrusted JSON text: refuses nesting deeper than 64 levels and the keys `__proto__`, `constructor` and `prototype` at any depth. A message never quotes the text. */
export function readJson(text: string): JsonRead {
  const deep = depthProblem(text);
  if (deep !== null) return { ok: false, message: deep };
  const found: { key: string | null } = { key: null };
  let value: unknown;
  try {
    value = JSON.parse(text, (key: string, inner: unknown) => {
      if (FORBIDDEN_KEYS.has(key)) found.key ??= key;
      return inner;
    });
  } catch (error) {
    const place = error instanceof Error ? /at position \d+/.exec(error.message)?.[0] : undefined;
    return { ok: false, message: place === undefined ? "not valid JSON" : `not valid JSON ${place}` };
  }
  if (found.key !== null) return { ok: false, message: `the key "${found.key}" is not allowed` };
  return { ok: true, value };
}
