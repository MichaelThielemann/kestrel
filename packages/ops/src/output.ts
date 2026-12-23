import { isKestrelError } from "@michaelthielemann/kestrel/errors";
import { STORAGE_REASONS, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { messageOf, notesOf, OpsError, type FailureNotes } from "./errors.ts";
import { fixedText, literal, type Redactor } from "./redact.ts";

/** Where a command's lines go; every line passes the redactor first. */
export interface Output {
  info(line: string): void;
  /** `notes` go below the line, each as a line of its own. */
  warn(line: string, notes?: FailureNotes): void;
  /** `notes` go below the line, each as a line of its own. */
  error(line: string, notes?: FailureNotes): void;
}

/** Writes lines to two streams through a redactor; `quiet` keeps `info` off stdout, for `--json`. */
export function createOutput(redactor: Redactor, stdout: (text: string) => void, stderr: (text: string) => void, quiet = false): Output {
  const failed = (label: "warning" | "error") => (line: string, notes: FailureNotes = {}): void => {
    stderr(`${label}: ${redactor.apply(line)}\n`);
    if (notes.output !== undefined) stderr(`output: ${redactor.apply(notes.output)}\n`);
    if (notes.hint !== undefined) stderr(`hint: ${redactor.apply(notes.hint)}\n`);
  };
  return {
    info: (line) => {
      if (!quiet) stdout(redactor.apply(line) + "\n");
    },
    warn: failed("warning"),
    error: failed("error"),
  };
}

const WRITTEN_FOR_THE_OPERATOR: ReadonlySet<string> = new Set(["OpsError", "StoreError", "PreconditionFailed", "ObjectMissing", "Interrupted"]);

function describedFailure(error: unknown, command: string): string {
  const message = messageOf(error);
  if (isKestrelError(error) || (error instanceof Error && WRITTEN_FOR_THE_OPERATOR.has(error.name))) return message;
  const name = error instanceof Error && error.name !== "Error" ? `${error.name}: ` : "";
  return fixedText`${literal(command)} failed: ${literal(STORAGE_REASONS[storageReasonOf(error)].text)} (${name}${message})`;
}

/**
 * Prints the failure that ended `command`, with its hint and program output, and returns what the journal and the
 * `--json` document say about it. An error no part of the tool described is named with the command it ended.
 */
export function reportFailure(out: Output, error: unknown, command: string): { message: string; element: string | null; backupId: string | undefined; exitCode: 1 | 2 } {
  const opsError = error instanceof OpsError ? error : null;
  const message = describedFailure(error, command);
  out.error(opsError?.element !== undefined && !message.includes(opsError.element) ? fixedText`${opsError.element}: ${message}` : message, notesOf(error));
  return { message, element: opsError?.element ?? null, backupId: opsError?.backupId, exitCode: opsError?.exitCode ?? 1 };
}
