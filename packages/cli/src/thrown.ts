import { STORAGE_REASONS, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";

/** What a command prints about a value that was thrown: the message, and the fix where one is known. */
export interface Described {
  message: string;
  hint?: string | undefined;
}

const missingFile = (thrown: unknown): boolean =>
  typeof thrown === "object" && thrown !== null && Reflect.get(thrown, "code") === "ENOENT";

/**
 * `<what> failed: <cause>` for a thrown value: the reason of a storage or file-system error before its message, with its
 * fix, otherwise the message of the error alone. A file that is missing keeps its own message, which names it.
 */
export function describeThrown(what: string, thrown: unknown): Described {
  const text = thrown instanceof Error ? thrown.message : String(thrown);
  const reason = missingFile(thrown) ? "storage-unknown" : storageReasonOf(thrown);
  if (reason === "storage-unknown") return { message: `${what} failed: ${text}` };
  return { message: `${what} failed: ${STORAGE_REASONS[reason].text} (${text})`, hint: STORAGE_REASONS[reason].hint };
}

/** The lines a command prints for {@link Described}: the message, below it each of the `entries` it is about, and last the fix as `hint: …`. */
export function linesOf(described: Described & { entries?: readonly string[] }): string[] {
  return [
    described.message,
    ...(described.entries ?? []),
    ...(described.hint === undefined ? [] : [`hint: ${described.hint}`]),
  ];
}

/** {@link linesOf} as one text, each line ended. */
export function describedLines(described: Described): string {
  return linesOf(described)
    .map((line) => `${line}\n`)
    .join("");
}
