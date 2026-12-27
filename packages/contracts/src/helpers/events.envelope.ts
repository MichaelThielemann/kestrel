import { randomUUID } from "node:crypto";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { requestIdOf, type Context } from "@michaelthielemann/kestrel/context";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import type { EventEnvelope, EventIdentity, RelayEntry, RelayReport } from "../events.steps.ts";
import type { EventData } from "../events.ts";
import { isRecord } from "./guards.ts";

/** Splits an `events.emit` step argument into the event name and whether `?with=result` (or any alias of it) enables carrying the result. */
export function parseEmitSpec(spec: string): { name: string; withResult: boolean } {
  const questionMark = spec.indexOf("?");
  const name = questionMark === -1 ? spec : spec.slice(0, questionMark);
  const withResult = questionMark !== -1 && new URLSearchParams(spec.slice(questionMark + 1)).get("with") === "result";
  return { name, withResult };
}

interface ResultShape {
  id?: unknown;
  document?: { id?: unknown };
  ids?: unknown;
}

/** The envelope of an emitted event together with the request its run goes back to. */
export interface TracedEnvelope extends EventEnvelope {
  /** Absent for a run that goes back to no request, and in an event a release before 7.0 stored. */
  requestId?: string;
}

/** Builds the envelope both delivery modules' `events.emit` step produces for a given pipeline context. */
export function eventEnvelope(spec: string, ctx: Context): { name: string; envelope: TracedEnvelope } {
  const { name, withResult } = parseEmitSpec(spec);
  const result = boundaryCast<ResultShape | undefined>(ctx.result, "json");
  const id =
    typeof result?.id === "string"
      ? result.id
      : typeof result?.document?.id === "string"
        ? result.document.id
        : typeof ctx.params.id === "string"
          ? ctx.params.id
          : null;
  const envelope: TracedEnvelope = {
    eventId: randomUUID(),
    event: name,
    at: Date.now(),
    runId: ctx.runId,
    identity: ctx.identity ?? null,
    params: ctx.params,
    id,
    ip: ctx.ip ?? null,
  };
  if (Array.isArray(result?.ids) && result.ids.every((v): v is string => typeof v === "string"))
    envelope.ids = result.ids;
  if (withResult) envelope.result = ctx.result ?? null;
  if (ctx.requestId !== undefined) envelope.requestId = ctx.requestId;
  return { name, envelope };
}

/** What an event goes back to, under the names a run's input and the log lines take. */
export interface EventOrigin {
  parentRunId?: string;
  requestId?: string;
}

/**
 * The run and the request the data of an event names. Both are absent for an event raised outside a pipeline,
 * `requestId` also for one a release before 7.0 stored.
 */
export function eventOrigin(data: EventData): EventOrigin {
  const requestId = typeof data.requestId === "string" ? requestIdOf(data.requestId) : undefined;
  return {
    ...(typeof data.runId === "string" ? { parentRunId: data.runId } : {}),
    ...(requestId === undefined ? {} : { requestId }),
  };
}

/** An event run that did not succeed. */
export interface FailedRun {
  runId: string;
  status: number;
  step?: string;
  error: string;
  code?: string;
  /** The `details.reason` of the answer. */
  reason?: string;
}

/** The {@link FailedRun} of a result with a status of 400 or above. */
export function failedRunData(result: RunResult): FailedRun {
  const { runId, status, step, code, error } = result;
  const reason = result.details?.reason;
  return {
    runId,
    status,
    ...(step === undefined ? {} : { step }),
    error: error ?? code ?? `status ${status}`,
    ...(code === undefined ? {} : { code }),
    ...(typeof reason === "string" ? { reason } : {}),
  };
}

/**
 * The data of a log line about a failed event run. A run refused with a status below 500 leaves `error` out, since that
 * text may repeat what the caller sent.
 */
export function failedRunLine<T extends Partial<FailedRun>>({
  status,
  error,
  ...rest
}: T): Omit<T, "status" | "error"> & { error?: string } {
  return { ...rest, ...(error === undefined || (status !== undefined && status < 500) ? {} : { error }) };
}

/**
 * Guarantees `eventId`, `event` and `at` on data raised through `events@1`. Values the emitter supplied for
 * those three keys are kept; missing ones are filled. Every other field of `data` keeps its name, its value
 * and its meaning.
 */
export function withEventIdentity(event: string, data: EventData): EventData & EventIdentity {
  const identity: EventIdentity = {
    eventId: typeof data.eventId === "string" ? data.eventId : randomUUID(),
    event: typeof data.event === "string" ? data.event : event,
    at: typeof data.at === "number" ? data.at : Date.now(),
  };
  if (data.eventId === identity.eventId && data.event === identity.event && data.at === identity.at) {
    return boundaryCast<EventData & EventIdentity>(data, "json");
  }
  const out: Record<string, unknown> = { ...identity };
  for (const [key, value] of Object.entries(data)) if (!Object.hasOwn(identity, key)) out[key] = value;
  return boundaryCast<EventData & EventIdentity>(out, "json");
}

/** Folds per-pipeline statuses into the summary: `error` beats `pending`/`queued` beats `done`. */
export function relaySummary(pipelines: readonly RelayEntry[]): RelayReport["status"] {
  if (pipelines.some((p) => p.status === "error")) return "error";
  if (pipelines.some((p) => p.status === "pending" || p.status === "queued")) return "pending";
  return "done";
}

/**
 * Merges `_events` into a result: creates an object when `result` is `undefined`, merges into an
 * existing record. A defined non-object result is a wiring error, the same way `authz.listRoles`
 * treats it.
 */
export function mergeRelayReport(result: unknown, report: RelayReport, moduleName: string): unknown {
  if (result === undefined) return { _events: report };
  if (isRecord(result)) return { ...result, _events: report };
  throw new Error(`${moduleName}: cannot add _events to a non-object result`);
}
