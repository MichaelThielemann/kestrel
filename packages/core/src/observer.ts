import type { Trigger } from "./context.ts";
import { errorData } from "./errorData.ts";
import type { Logger, StepLog } from "./logger.ts";

export interface RunStartEvent {
  runId: string;
  parentRunId?: string;
  requestId?: string;
  pipeline: string;
  trigger: Trigger;
  at: number;
}

export interface RunEndEvent extends RunStartEvent {
  ms: number;
  status: number;
  outcome: "ok" | "fail" | "error";
  code?: string;
  /** Only for a status of 400 and above: whether the same run can succeed without a change, as a client would see it. */
  retryable?: boolean;
  step?: string;
  /** Only for a status of 400 and above: the failure message a client would see, truncated and without a stack. A thrown error contributes its name only. */
  message?: string;
  /** Only for a status of 400 and above: the failure details a client would see. */
  details?: Record<string, unknown>;
  /** The client address the run was started with, when its trigger had one. */
  ip?: string;
  /** The id of the identity on the context when the run ended; for a failed run, the one known before the failing step. */
  identityId?: string;
}

export interface StepStartEvent {
  runId: string;
  pipeline: string;
  step: string;
  at: number;
}

export interface StepEndEvent extends StepStartEvent {
  ms: number;
  status: number;
  outcome: StepLog["outcome"];
}

/** Every method is optional and synchronous; a throwing observer is logged and never touches the run. */
export interface RunObserver {
  runStart?(event: RunStartEvent): void;
  runEnd?(event: RunEndEvent): void;
  /** Called synchronously right before the step's input is checked and its function runs, so an observer that records `runId` here sees it before any code of the step does. */
  stepStart?(event: StepStartEvent): void;
  /** Called once for every `stepStart`, whatever the step ends in: `Ok`, an `Err`, a throw, an input that fails its schema, or an undeclared write. */
  stepEnd?(event: StepEndEvent): void;
}

export type Unobserve = () => void;

export interface ObserverHub {
  observer: RunObserver;
  observe: (observer: RunObserver) => Unobserve;
}

interface ObservedRun {
  runId: string;
  requestId?: string;
  pipeline: string;
  step?: string;
}

function threwLine(method: keyof RunObserver, { runId, requestId, pipeline, step }: ObservedRun, thrown: unknown): [string, Record<string, unknown>] {
  const type = thrown instanceof Error ? thrown.name : typeof thrown;
  return [`run observer ${method} threw ${type}`, { runId, ...(requestId === undefined ? {} : { requestId }), pipeline, ...(step === undefined ? {} : { step }), ...errorData(thrown) }];
}

export function createObserverHub(logger: Logger): ObserverHub {
  const observers = new Set<RunObserver>();
  const fanout = (method: keyof RunObserver, event: ObservedRun, call: (observer: RunObserver) => void): void => {
    for (const observer of observers) {
      try {
        call(observer);
      } catch (err) {
        logger.error(...threwLine(method, event, err));
      }
    }
  };
  return {
    observer: {
      runStart: (e) => fanout("runStart", e, (o) => o.runStart?.(e)),
      runEnd: (e) => fanout("runEnd", e, (o) => o.runEnd?.(e)),
      stepStart: (e) => fanout("stepStart", e, (o) => o.stepStart?.(e)),
      stepEnd: (e) => fanout("stepEnd", e, (o) => o.stepEnd?.(e)),
    },
    observe: (observer) => {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
  };
}
