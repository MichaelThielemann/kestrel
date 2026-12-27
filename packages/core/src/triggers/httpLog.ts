import { errorData } from "../errorData.ts";
import type { Logger } from "../logger.ts";
import type { BodyBudgetUse } from "./bodyBudget.ts";

const REASON_LIMIT = 200;

/** One request as its `http` log line records it. */
export interface HttpLogEntry {
  /** The `X-Kestrel-Run-Id` of the response. */
  runId: string | undefined;
  requestId?: string | undefined;
  method: string | undefined;
  /** The URL path, without the query string. */
  path: string;
  pipeline?: string | undefined;
  status: number;
  /** The `performance.now()` at which the request arrived; `ms` runs from it. */
  begin: number;
  ip?: string | undefined;
  reason?: string | undefined;
  declaredBytes?: number | undefined;
  /** Set when the body did not fit beside those of the other requests; its fields join the line. */
  budgetUse?: BodyBudgetUse | undefined;
}

/**
 * The fields of the `http` line both HTTP paths log for one request: absent values are left out,
 * `reason` is cut to 200 characters and `ms` is the time since `begin`, rounded to 0.01.
 */
export function httpLogLine(entry: HttpLogEntry): Record<string, unknown> {
  const { runId, requestId, method, path, pipeline, status, begin, ip, reason, declaredBytes, budgetUse } = entry;
  return {
    runId,
    ...(requestId === undefined ? {} : { requestId }),
    method,
    path,
    ...(pipeline === undefined ? {} : { pipeline }),
    status,
    ms: Math.round((performance.now() - begin) * 100) / 100,
    ...(ip === undefined ? {} : { ip }),
    ...(reason === undefined
      ? {}
      : { reason: reason.length > REASON_LIMIT ? `${reason.slice(0, REASON_LIMIT)}…` : reason }),
    ...(declaredBytes === undefined ? {} : { declaredBytes }),
    ...budgetUse,
  };
}

/** Writes the `http` line of {@link httpLogLine}: through `logger.error` from status 500, through `logger.info` below. */
export function logHttpLine(logger: Logger, entry: HttpLogEntry): void {
  logger[entry.status >= 500 ? "error" : "info"]("http", httpLogLine(entry));
}

/**
 * Writes the `http handler failed` line of a request whose handler threw, beside its `http` line: the error with its
 * causes and stack, under the ids of the answer.
 */
export function logHttpCrash(
  logger: Logger,
  entry: Pick<HttpLogEntry, "runId" | "requestId" | "method" | "path" | "pipeline">,
  thrown: unknown,
): void {
  const { runId, requestId, method, path, pipeline } = entry;
  const { error, stack, ...known } = errorData(thrown);
  logger.error("http handler failed", {
    ...(runId === undefined ? {} : { runId }),
    ...(requestId === undefined ? {} : { requestId }),
    method,
    path,
    ...(pipeline === undefined ? {} : { pipeline }),
    error,
    ...known,
    code: "INTERNAL",
    ...(stack === undefined ? {} : { stack }),
  });
}
