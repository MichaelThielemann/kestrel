import { describeFailure, notesOf, OpsError, type FailureNotes } from "./errors.ts";
import { fixedText, type Redactor } from "./redact.ts";

/** Where a command's lines go; every line passes the redactor first. */
export interface Output {
  /** `notes` go to the error output, each as a line of its own; a quiet output prints them too. */
  info(line: string, notes?: FailureNotes): void;
  /** `notes` go below the line, each as a line of its own. */
  warn(line: string, notes?: FailureNotes): void;
  /** `notes` go below the line, each as a line of its own. */
  error(line: string, notes?: FailureNotes): void;
}

/** Writes lines to two streams through a redactor; `quiet` keeps `info` off stdout, for `--json`. */
export function createOutput(redactor: Redactor, stdout: (text: string) => void, stderr: (text: string) => void, quiet = false): Output {
  const below = (notes: FailureNotes): void => {
    if (notes.output !== undefined) stderr(`output: ${redactor.apply(notes.output)}\n`);
    if (notes.hint !== undefined) stderr(`hint: ${redactor.apply(notes.hint)}\n`);
  };
  const failed = (label: "warning" | "error") => (line: string, notes: FailureNotes = {}): void => {
    stderr(`${label}: ${redactor.apply(line)}\n`);
    below(notes);
  };
  return {
    info: (line, notes = {}) => {
      if (!quiet) stdout(redactor.apply(line) + "\n");
      below(notes);
    },
    warn: failed("warning"),
    error: failed("error"),
  };
}

/**
 * Prints the failure that ended `command`, with its hint and program output, and returns what the journal and the
 * `--json` document say about it. An error no part of the tool described is named with the command it ended.
 */
export function reportFailure(out: Output, error: unknown, command: string): { message: string; code: string | undefined; element: string | null; backupId: string | undefined; exitCode: 1 | 2 } {
  const opsError = error instanceof OpsError ? error : null;
  const message = describeFailure(error, command);
  out.error(opsError?.element !== undefined && !message.includes(opsError.element) ? fixedText`${opsError.element}: ${message}` : message, notesOf(error));
  return { message, code: opsError?.code, element: opsError?.element ?? null, backupId: opsError?.backupId, exitCode: opsError?.exitCode ?? 1 };
}
