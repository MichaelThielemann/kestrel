import { causeChain, memberOf, stringMember } from "./causes.ts";

/**
 * One member per throw-site family in the boot engine (`boot.ts`, `sort.ts`, `dataflow.ts`,
 * `registry.ts`, `load.ts`), plus `instance-locked`, which a module's `setup()` throws when
 * another process holds its database file, `pending-migrations`, which the migrations module throws when it is set
 * to check and a migration is still pending, `local-start-without-database`, which a module that restores the database
 * throws in a local start without its file, `listen-failed`, which `start()` throws when the HTTP server cannot
 * open its address, and `start-after-stop`, which `start()` throws once `stop()` was called. Covered by semver from 6.0.0: a minor release may add a
 * code, so code reading it must handle one it does not recognize instead of assuming today's set is complete.
 * `KestrelBootError.reason` and every message text stay uncovered and may change in any release.
 */
export type BootErrorCode =
  | "invalid-config"
  | "module-not-loaded"
  | "module-listed-twice"
  | "contract-provided-twice"
  | "before-and-requires"
  | "missing-provider"
  | "provides-itself"
  | "dependency-cycle"
  | "module-name-contract"
  | "invalid-module-config"
  | "invalid-config-schema"
  | "setup-failed"
  | "instance-locked"
  | "database-locked"
  | "pending-migrations"
  | "local-start-without-database"
  | "missing-methods"
  | "steps-threw"
  | "invalid-read-path"
  | "invalid-write-path"
  | "invalid-effect"
  | "invalid-store-flag"
  | "step-not-function"
  | "step-registered-twice"
  | "step-undescribed"
  | "describe-shape"
  | "describe-threw"
  | "describe-unknown-step"
  | "pipeline-defined-twice"
  | "pipeline-empty"
  | "unknown-step"
  | "step-argument"
  | "atomic-unsafe-step"
  | "svg-without-sanitizer"
  | "invalid-allowlist"
  | "unknown-trigger-pipeline"
  | "invalid-trigger"
  | "unknown-time-zone"
  | "duplicate-route"
  | "unsatisfied-read"
  | "optional-read-order"
  | "event-hooks-twice"
  | "event-hook-missing"
  | "atomic-scope-twice"
  | "atomic-scope-missing"
  | "undeclared-output"
  | "undeclared-required"
  | "output-fold-contradiction"
  | "terminal-output-misplaced"
  | "unsupported-schema-keyword"
  | "attach-failed"
  | "settle-failed"
  | "table-named-twice"
  | "listen-failed"
  | "start-after-stop"
  | "load-failed"
  | "no-default-export"
  | "not-a-module"
  | "not-a-pipeline"
  | "module-unresolved"
  | "config-not-object"
  | "pipelines-not-directory";

const BOOT_ERROR = Symbol.for("kestrel.bootError");

export class KestrelBootError extends Error {
  readonly module: string;
  readonly reason: string;
  readonly code: BootErrorCode;

  constructor(module: string, reason: string, code: BootErrorCode, options?: ErrorOptions) {
    super(`[${module}] ${reason}`, options);
    this.name = "KestrelBootError";
    this.module = module;
    this.reason = reason;
    this.code = code;
    Object.defineProperty(this, BOOT_ERROR, { value: true });
  }
}

/**
 * Whether `value` is a `KestrelBootError`, also one created by another copy of this package
 * loaded into the same process, which `instanceof` does not recognize.
 */
export function isKestrelBootError(value: unknown): value is KestrelBootError {
  if (value instanceof KestrelBootError) return true;
  if (!(value instanceof Error) || Reflect.get(value, BOOT_ERROR) !== true) return false;
  return (
    typeof Reflect.get(value, "module") === "string" &&
    typeof Reflect.get(value, "reason") === "string" &&
    typeof Reflect.get(value, "code") === "string"
  );
}

export type CoreCode =
  | "VALIDATION"
  | "NOT_FOUND"
  | "CONFLICT"
  | "FORBIDDEN"
  | "UNAUTHENTICATED"
  | "RATE_LIMITED"
  | "DANGLING_REF"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED"
  | "TRANSIENT"
  | "INTERNAL";

export interface KestrelError<C extends string = string> {
  readonly code: C;
  readonly status: number;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
  /**
   * What the operator can do about the cause, as one imperative that may name a setting, a command or a path.
   * Written to the log line of the failure only: no HTTP answer, run result or observer event carries it.
   */
  readonly hint?: string;
}

/** The one place a core code becomes an HTTP status. Nothing else maps codes to numbers. */
export const STATUS_OF: Readonly<Record<CoreCode, number>> = {
  VALIDATION: 400,
  DANGLING_REF: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED: 415,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  TRANSIENT: 503,
};

const RETRYABLE: ReadonlySet<CoreCode> = new Set<CoreCode>(["TRANSIENT", "RATE_LIMITED"]);

export interface FailureOptions {
  details?: Record<string, unknown>;
  cause?: unknown;
  /** See {@link KestrelError.hint}. */
  hint?: string;
}

type Mutable<C extends string> = { -readonly [K in keyof KestrelError<C>]: KestrelError<C>[K] };

function transientCause(code: CoreCode, cause: unknown): KestrelError | undefined {
  if (code !== "TRANSIENT") return undefined;
  const inner = causeChain(cause).find(isKestrelError);
  return inner?.code === "TRANSIENT" ? inner : undefined;
}

/**
 * Builds the failure of a core code. A `TRANSIENT` failure whose `cause` is itself a `TRANSIENT` failure, or an
 * `Error` with one behind it, keeps that failure's `retryable` and `details.reason`, so a wrapper cannot turn a
 * permanent cause into a retryable one. A `reason` in the wrapper's own `details` comes first, and no other detail of
 * the cause is taken over.
 */
export function failure<C extends CoreCode>(code: C, message: string, options: FailureOptions = {}): KestrelError<C> {
  const inner = transientCause(code, options.cause);
  const error: Mutable<C> = {
    code,
    status: STATUS_OF[code],
    message,
    retryable: inner?.retryable ?? RETRYABLE.has(code),
  };
  const reason = inner?.details?.reason;
  if (typeof reason === "string" && options.details?.reason === undefined)
    error.details = { ...options.details, reason };
  else if (options.details !== undefined) error.details = options.details;
  if (options.cause !== undefined) error.cause = options.cause;
  if (options.hint !== undefined) error.hint = options.hint;
  return error;
}

/** For codes a contract declares itself; `status` is fixed by the contract file, never at a call site. */
export function customFailure<C extends string>(
  code: C,
  status: number,
  message: string,
  options: FailureOptions & { retryable?: boolean } = {},
): KestrelError<C> {
  const error: Mutable<C> = { code, status, message, retryable: options.retryable ?? false };
  if (options.details !== undefined) error.details = options.details;
  if (options.cause !== undefined) error.cause = options.cause;
  if (options.hint !== undefined) error.hint = options.hint;
  return error;
}

export function isKestrelError(value: unknown): value is KestrelError {
  return (
    stringMember(value, "code") !== undefined &&
    typeof memberOf(value, "status") === "number" &&
    stringMember(value, "message") !== undefined &&
    typeof memberOf(value, "retryable") === "boolean"
  );
}
