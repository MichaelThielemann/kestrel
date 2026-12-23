import { isKestrelError } from "@michaelthielemann/kestrel/errors";
import { storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { fixedText } from "./redact.ts";

/** What stands beside the message of an {@link OpsError}. */
export interface OpsErrorOptions {
  /** A backup the command wrote and verified before it failed, so a caller can still use it. */
  backupId?: string | undefined;
  /** The fix alone, in short; the terminal shows it as a line of its own, and neither the journal nor a `--json` document holds it. */
  hint?: string | undefined;
  /** What another program wrote about the failure, shortened and free of credentials. Only the terminal shows it: neither the journal nor a `--json` document holds it. */
  output?: string | undefined;
  /** What was caught; the terminal shows its `hint` and `output` when this error has none. */
  cause?: unknown;
}

/**
 * A failure the tool reports to the operator and ends the command with: exit code 1 when a check failed or the tool
 * refused a step, 2 for a usage or configuration error. `element` names the backup part, key or step concerned. The
 * message says what failed and why; the fix is the `hint` of {@link OpsErrorOptions}.
 */
export class OpsError extends Error {
  override readonly name = "OpsError";

  readonly exitCode: 1 | 2;
  readonly element?: string | undefined;
  /** See {@link OpsErrorOptions.backupId}. */
  readonly backupId?: string | undefined;
  /** See {@link OpsErrorOptions.hint}. */
  readonly hint?: string | undefined;
  /** See {@link OpsErrorOptions.output}. */
  readonly output?: string | undefined;

  constructor(
    message: string,
    exitCode: 1 | 2 = 1,
    element?: string,
    options: OpsErrorOptions | string = {},
  ) {
    const { backupId, hint, output, cause } = typeof options === "string" ? { backupId: options } : options;
    super(message, cause === undefined ? undefined : { cause });
    this.exitCode = exitCode;
    this.element = element;
    this.backupId = backupId;
    this.hint = hint;
    this.output = output;
  }
}

/** The lines the terminal shows below the message of a failure. */
export interface FailureNotes {
  hint?: string;
  output?: string;
}

const FULL_DISK_HINT = fixedText`free space on this machine, or raise its quota`;

function firstText(cause: unknown, member: "hint" | "output"): string | undefined {
  const seen = new Set<unknown>();
  for (let link = cause; typeof link === "object" && link !== null && !seen.has(link); link = Reflect.get(link, "cause")) {
    seen.add(link);
    const text: unknown = Reflect.get(link, member);
    if (typeof text === "string" && (member === "hint" || Reflect.get(link, "name") === "OpsError")) return text;
  }
  return undefined;
}

/** The hint and the program output of a caught value: the first of each along its `cause` chain, and the hint of a full disk for a system or SQLite error that says so. */
export function notesOf(cause: unknown): FailureNotes {
  const hint = firstText(cause, "hint") ?? (storageReasonOf(cause) === "storage-full" ? FULL_DISK_HINT : undefined);
  const output = firstText(cause, "output");
  return { ...(hint === undefined ? {} : { hint }), ...(output === undefined ? {} : { output }) };
}

/** The message of a caught value; one without a message is named by its code or its name. */
export function messageOf(cause: unknown): string {
  if (isKestrelError(cause)) return cause.message;
  if (!(cause instanceof Error)) return String(cause);
  if (cause.message !== "") return cause.message;
  const code: unknown = Reflect.get(cause, "code");
  return typeof code === "string" ? code : cause.name;
}
