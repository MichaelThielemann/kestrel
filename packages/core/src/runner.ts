import { randomUUID } from "node:crypto";
import type { AtomicOutcome, AtomicScope, AtomicScopeInfo, AtomicVerdict } from "./atomic.ts";
import { createContext, DONE, requestIdOf, type Context, type ContextInput, type Trigger } from "./context.ts";
import { isError } from "./causes.ts";
import { errorData, thrownName } from "./errorData.ts";
import { logWarn, type Logger, type StepLog } from "./logger.ts";
import type { GroupEndEvent, RunEndEvent, RunObserver, RunStartEvent, StepStartEvent } from "./observer.ts";
import type { ResolvedStep } from "./registry.ts";
import { failure, isKestrelError, type KestrelError } from "./errors.ts";
import { isErr, type Result } from "./result.ts";
import {
  coerceQuery,
  resolveOutputSchema,
  validateSchema,
  type SchemaProblem,
  type UnknownProperty,
} from "./schema.ts";
import { isPlainObject, isRecord } from "./guards.ts";
import type { JsonSchema, StepDescription } from "./defineModule.ts";
import { writeRoot } from "./writes.ts";

export interface ResolvedPipeline {
  name: string;
  steps: readonly ResolvedStep[];
}

export interface RunResult {
  runId: string;
  requestId?: string;
  status: number;
  result?: unknown;
  error?: string;
  code?: string;
  retryable?: boolean;
  step?: string;
  details?: Record<string, unknown>;
  /** The `responseHeaders` the last step left on the context of a successful run. */
  headers?: Record<string, string>;
  /** The `responseCookies` the last step left on the context of a successful run. */
  cookies?: string[];
}

export type Runner = (pipeline: string, input: ContextInput) => Promise<RunResult>;

export interface RunPipelineOptions {
  /** Dev/test only: after every step that writes to `result`, validates it against the pipeline's `describe().output` folded up to that step; a mismatch throws naming the step and the JSON path. Off by default, so production pays nothing for it. */
  validateOutput?: boolean;
  /** Wraps an atomic group in one all-or-nothing scope; absent when no loaded module provides one, in which case no pipeline has a group (boot guarantees it). */
  atomicScope?: AtomicScope;
  /** Which step outcomes reach `logger.step`: `"all"` (the default) every one, `"errors"` every outcome but `ok`, `"off"` none. The observer and the log line of a failed step are the same in every mode. */
  stepLog?: "all" | "errors" | "off";
}

export interface RunTracker {
  /** Counts `fn` as an active run until it settles; `pipeline` names the run for {@link ActiveRunTracker.runs}. */
  track<T>(fn: () => Promise<T>, pipeline?: string): Promise<T>;
  active(): number;
  drain(timeoutMs: number): Promise<boolean>;
}

/** A run counted by a tracker: the pipeline it was tracked under, if any, and when it started (epoch milliseconds). */
export interface ActiveRun {
  pipeline?: string;
  startedAt: number;
}

/** The tracker `createRunTracker()` returns: a {@link RunTracker} that also lists its active runs. */
export interface ActiveRunTracker extends RunTracker {
  /** The active runs in the order they started. */
  runs(): readonly ActiveRun[];
}

export function createRunTracker(now: () => number = () => Date.now()): ActiveRunTracker {
  const active = new Set<ActiveRun>();
  const idle = new Set<() => void>();
  return {
    async track(fn, pipeline) {
      const entry: ActiveRun = pipeline === undefined ? { startedAt: now() } : { pipeline, startedAt: now() };
      active.add(entry);
      try {
        return await fn();
      } finally {
        active.delete(entry);
        if (active.size === 0) for (const resolve of [...idle]) resolve();
      }
    },
    active: () => active.size,
    runs: () => [...active].map((run) => ({ ...run })),
    drain(timeoutMs) {
      if (active.size === 0) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const onIdle = () => {
          clearTimeout(timer);
          idle.delete(onIdle);
          resolve(true);
        };
        const timer = setTimeout(
          () => {
            idle.delete(onIdle);
            resolve(false);
          },
          Math.min(Math.max(0, timeoutMs), 2 ** 31 - 1),
        );
        idle.add(onIdle);
      });
    },
  };
}

function isResult(value: unknown): value is Result<unknown, KestrelError> {
  if (!isRecord(value)) return false;
  if (value.ok === true) return "value" in value;
  return value.ok === false && isKestrelError(value.error);
}

function isContext(value: unknown): value is Context {
  if (!isRecord(value)) return false;
  const record = (v: unknown): boolean => typeof v === "object" && v !== null;
  return (
    record(value.trigger) &&
    record(value.payload) &&
    record(value.params) &&
    record(value.headers) &&
    Array.isArray(value.files) &&
    typeof value.fail === "function" &&
    typeof value.done === "function"
  );
}

function wrote(after: Context, path: string): boolean {
  let value: unknown = after;
  for (const segment of path.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, segment)) return false;
    value = Reflect.get(value, segment);
  }
  return true;
}

function checkWrites(step: ResolvedStep, before: Context, after: Context): void {
  const declared = step.description.writes;
  const roots = new Set(declared.map(writeRoot));
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (Object.is(Reflect.get(before, key), Reflect.get(after, key))) continue;
    if (!roots.has(key)) throw new Error(`step "${step.name}" writes "${key}" without declaring it`);
  }
  for (const path of declared) {
    if (path.endsWith("?") || wrote(after, path)) continue;
    throw new Error(
      `step "${step.name}" declares writes "${path}" but did not write it (declare "${path}?" for a conditional write)`,
    );
  }
}

function writesResult(step: ResolvedStep): boolean {
  return step.description.writes.some((path) => writeRoot(path) === "result");
}

function optionalResultWrite(step: ResolvedStep): boolean {
  return step.description.writes.includes("result?");
}

function checkOutput(
  step: ResolvedStep,
  descriptionsSoFar: readonly StepDescription[],
  before: Context,
  after: Context,
): void {
  if (optionalResultWrite(step) && Object.is(before.result, after.result)) return;
  const schema = resolveOutputSchema(descriptionsSoFar);
  if (schema === undefined) return;
  const problems = validateSchema(schema, after.result);
  if (problems.length > 0) {
    throw new Error(
      `step "${step.name}": result does not match describe().output (${problems.map((p) => `${p.path} ${p.message}`).join("; ")})`,
    );
  }
}

function memberPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function narrowingProblem(before: unknown, after: unknown, path: string): string | undefined {
  if (Object.is(before, after)) return undefined;
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) return `changed the length of ${path}`;
    for (const [index, element] of after.entries()) {
      const problem = narrowingProblem(before[index], element, `${path}[${index}]`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (isPlainObject(before) && isPlainObject(after)) {
    for (const key of Object.keys(after)) {
      if (!Object.hasOwn(before, key)) return `added ${memberPath(path, key)}`;
      const problem = narrowingProblem(before[key], after[key], memberPath(path, key));
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  return `changed ${path}`;
}

function checkNarrowing(step: ResolvedStep, before: Context, after: Context): void {
  if (Object.is(before.result, after.result)) return;
  const problem = narrowingProblem(before.result, after.result, "$");
  if (problem !== undefined) throw new Error(`step "${step.name}" declares narrows but ${problem}`);
}

function declaresOnlyTerminal(description: StepDescription): boolean {
  return (
    description.terminalOutput !== undefined &&
    description.output === undefined &&
    description.extendsOutput === undefined &&
    description.extendsItems === undefined
  );
}

function checkOnlyTerminal(step: ResolvedStep, before: Context, after: Context): void {
  if (!declaresOnlyTerminal(step.description) || Object.is(before.result, after.result)) return;
  throw new Error(`step "${step.name}" changed result without ctx.done() but declares only terminalOutput`);
}

function checkTerminalOutput(step: ResolvedStep, after: Context): void {
  const schema = step.description.terminalOutput;
  if (schema === undefined) {
    throw new Error(`step "${step.name}" ended the run with ctx.done() without declaring describe().terminalOutput`);
  }
  const problems = validateSchema(schema, after.result);
  if (problems.length > 0) {
    throw new Error(
      `step "${step.name}": result does not match describe().terminalOutput (${problems.map((p) => `${p.path} ${p.message}`).join("; ")})`,
    );
  }
}

function bodyMembersInQuery(description: ResolvedStep["description"], ctx: Context): SchemaProblem[] {
  const members =
    isRecord(description.input) && isRecord(description.input.properties) ? description.input.properties : undefined;
  if (members === undefined) return [];
  return Object.keys(ctx.query)
    .filter(
      (key) =>
        Object.hasOwn(members, key) && !(description.query !== undefined && Object.hasOwn(description.query, key)),
    )
    .map((key) => ({ path: `$.${key}`, message: "is a body member and must not be sent in the query" }));
}

function inputSchema({ input, requiredUnless }: ResolvedStep["description"], ctx: Context): JsonSchema | undefined {
  if (
    input === undefined ||
    requiredUnless === undefined ||
    !Object.hasOwn(ctx, requiredUnless) ||
    Reflect.get(ctx, requiredUnless) === undefined
  )
    return input;
  const { required: _judgedByTheStep, ...schema } = input;
  void _judgedByTheStep;
  return schema;
}

function inputProblems(
  description: ResolvedStep["description"],
  ctx: Context,
  refused: UnknownProperty[],
): SchemaProblem[] {
  const input = inputSchema(description, ctx);
  const problems: SchemaProblem[] =
    input === undefined ? [] : [...bodyMembersInQuery(description, ctx), ...validateSchema(input, ctx.body, refused)];
  for (const key of description.requiredQuery ?? []) {
    if (!Object.hasOwn(ctx.query, key) || ctx.query[key] === undefined)
      problems.push({ path: `$.${key}`, message: "is required" });
  }
  const query = description.query;
  if (query !== undefined) {
    const coerced = coerceQuery(query, ctx.query);
    for (const [key, schema] of Object.entries(query)) {
      if (!Object.hasOwn(coerced, key)) continue;
      const inner: UnknownProperty[] = [];
      for (const problem of validateSchema(schema, coerced[key], inner))
        problems.push({ path: `$.${key}${problem.path.slice(1)}`, message: problem.message });
      for (const entry of inner) refused.push({ path: `$.${key}${entry.path.slice(1)}`, property: entry.property });
    }
  }
  return problems;
}

function runOutcome(result: RunResult, thrown: boolean): RunEndEvent["outcome"] {
  if (thrown) return "error";
  return result.status < 400 ? "ok" : "fail";
}

const MESSAGE_LIMIT = 500;

function truncate(message: string): string {
  return message.length > MESSAGE_LIMIT ? `${message.slice(0, MESSAGE_LIMIT)}…` : message;
}

type StepOutcome =
  | { kind: "ok"; ctx: Context }
  | { kind: "done"; result: RunResult }
  | { kind: "err"; result: RunResult }
  | { kind: "throw"; result: RunResult; thrownMessage: string };

interface RunIds {
  runId: string;
  requestId?: string;
  parentRunId?: string;
  pipeline: string;
}

interface RunFrame {
  ids: RunIds;
  trigger: Trigger;
  logger: Logger;
  observer: RunObserver;
  validateOutput: boolean;
  stepLog: NonNullable<RunPipelineOptions["stepLog"]>;
}

function lineData(run: RunFrame, step: string, failed: Record<string, unknown>): Record<string, unknown> {
  const { ids, trigger } = run;
  return {
    ...ids,
    step,
    ...(trigger.kind === "http" ? {} : { trigger: `${trigger.kind} ${trigger.name}` }),
    ...failed,
  };
}

function stepLine(run: RunFrame, step: ResolvedStep, what: string): string {
  return `pipeline "${run.ids.pipeline}" step "${step.name}" ${what}${step.atomic === undefined ? "" : "; its atomic group is to be rolled back"}`;
}

function logByStatus(run: RunFrame, step: string, line: string, failed: KestrelError): void {
  const { error, ...known } = errorData(failed);
  if (failed.status < 500) logWarn(run.logger, line, lineData(run, step, known));
  else run.logger.error(line, lineData(run, step, { error, ...known }));
}

function logFailure(run: RunFrame, step: ResolvedStep, failed: KestrelError): void {
  if (failed.status < 500 && failed.cause === undefined && failed.hint === undefined && step.atomic === undefined)
    return;
  logByStatus(run, step.name, stepLine(run, step, `failed with ${failed.code}`), failed);
}

function logThrown(run: RunFrame, step: ResolvedStep, thrown: unknown): void {
  const { error, stack, ...rest } = errorData(thrown);
  run.logger.error(
    stepLine(run, step, `threw ${thrownName(thrown)}`),
    lineData(run, step.name, { error, ...rest, code: "INTERNAL", ...(stack === undefined ? {} : { stack }) }),
  );
}

async function runStep(
  step: ResolvedStep,
  ctx: Context,
  run: RunFrame,
  descriptionsSoFar: StepDescription[],
): Promise<StepOutcome> {
  const { ids, logger, observer, validateOutput, stepLog } = run;
  const { runId, pipeline: pipelineName } = ids;
  const started = performance.now();
  const stepEvent: StepStartEvent = { runId, pipeline: pipelineName, step: step.name, at: Date.now() };
  observer.stepStart?.(stepEvent);
  const log = (outcome: StepLog["outcome"], status: number) => {
    const ms = elapsed(started);
    if (stepLog === "all" || (stepLog === "errors" && outcome !== "ok"))
      logger.step({ ...ids, step: step.name, ms, outcome });
    observer.stepEnd?.({ ...stepEvent, ms, status, outcome });
  };
  const unknownProperties: UnknownProperty[] = [];
  const problems = inputProblems(step.description, ctx, unknownProperties);
  if (problems.length > 0) {
    const details = unknownProperties.length > 0 ? { problems, unknownProperties } : { problems };
    const error = failure(
      "VALIDATION",
      `${step.name}: payload does not match schema (${problems.map((p) => `${p.path} ${p.message}`).join("; ")})`,
      { details },
    );
    log("fail(VALIDATION)", error.status);
    logFailure(run, step, error);
    return {
      kind: "err",
      result: {
        runId,
        status: error.status,
        error: error.message,
        code: error.code,
        retryable: error.retryable,
        step: step.name,
        details,
      },
    };
  }
  try {
    const out: unknown = await step.fn(ctx);
    if (!isResult(out)) {
      throw new Error(`step "${step.name}" returned ${typeof out} instead of a Result<Context>`);
    }
    if (isErr(out)) {
      const error = out.error;
      log(`fail(${error.code})`, error.status);
      logFailure(run, step, error);
      return {
        kind: "err",
        result: {
          runId,
          status: error.status,
          error: error.message,
          code: error.code,
          retryable: error.retryable,
          step: step.name,
          ...(error.details === undefined ? {} : { details: error.details }),
        },
      };
    }
    if (!isContext(out.value)) {
      throw new Error(`step "${step.name}" returned ${typeof out.value} instead of a Result<Context>`);
    }
    checkWrites(step, ctx, out.value);
    const before = ctx;
    const after = Object.freeze(out.value);
    const ended = Reflect.get(after, DONE) === true;
    if (ended && step.description.terminalOutput === undefined) {
      throw new Error(`step "${step.name}" ended the run with ctx.done() without declaring describe().terminalOutput`);
    }
    if (validateOutput) {
      if (ended) {
        checkTerminalOutput(step, after);
      } else {
        descriptionsSoFar.push(step.description);
        checkOnlyTerminal(step, before, after);
        if (step.description.narrows !== undefined) checkNarrowing(step, before, after);
        else if (writesResult(step)) checkOutput(step, descriptionsSoFar, before, after);
      }
    }
    log("ok", 200);
    if (ended)
      return {
        kind: "done",
        result: {
          runId,
          status: 200,
          result: after.result,
          ...(after.responseHeaders === undefined ? {} : { headers: after.responseHeaders }),
          ...(after.responseCookies === undefined ? {} : { cookies: after.responseCookies }),
        },
      };
    return { kind: "ok", ctx: after };
  } catch (caught) {
    log("error", 500);
    logThrown(run, step, caught);
    const unexpected = `${pipelineName}/${step.name}: unexpected ${isError(caught) ? thrownName(caught) : "Error"}`;
    return {
      kind: "throw",
      thrownMessage: unexpected,
      result: { runId, status: 500, error: unexpected, code: "INTERNAL", retryable: false, step: step.name },
    };
  }
}

function identityIdOf(ctx: Context): string | undefined {
  const identity: unknown = Reflect.get(ctx, "identity");
  if (typeof identity !== "object" || identity === null) return undefined;
  const id: unknown = Reflect.get(identity, "id");
  return typeof id === "string" ? id : undefined;
}

function errorResult(runId: string, step: string, error: KestrelError): RunResult {
  return {
    runId,
    status: error.status,
    error: error.message,
    code: error.code,
    retryable: error.retryable,
    step,
    ...(error.details === undefined ? {} : { details: error.details }),
  };
}

function runIds(
  runId: string,
  requestId: string | undefined,
  parentRunId: string | undefined,
  pipeline: string,
): RunIds {
  if (requestId === undefined && parentRunId === undefined) return { runId, pipeline };
  return {
    runId,
    ...(requestId === undefined ? {} : { requestId }),
    ...(parentRunId === undefined ? {} : { parentRunId }),
    pipeline,
  };
}

/** The answer of a run started after `stop()` has torn the modules down; it writes the run's log line. */
export function tornDownResult(pipeline: string, input: ContextInput, logger: Logger): RunResult {
  const error = failure(
    "TRANSIENT",
    `pipeline "${pipeline}" did not run: stop() has completed and the modules are torn down`,
  );
  const requestId = requestIdOf(input.headers?.["x-request-id"]) ?? requestIdOf(input.requestId);
  const ids = { runId: randomUUID(), ...(requestId === undefined ? {} : { requestId }) };
  logger.error(`pipeline "${pipeline}" did not run`, { ...ids, pipeline, ...errorData(error) });
  return { ...ids, status: error.status, error: error.message, code: error.code, retryable: error.retryable };
}

async function runGroup(
  atomicScope: AtomicScope,
  info: AtomicScopeInfo,
  observer: RunObserver,
  body: () => Promise<AtomicVerdict>,
): Promise<AtomicOutcome> {
  const asked = performance.now();
  let started: number | undefined;
  let outcome: AtomicOutcome | undefined;
  try {
    outcome = await atomicScope(info, () => {
      started = performance.now();
      return body();
    });
    return outcome;
  } finally {
    const event: GroupEndEvent = { pipeline: info.pipeline, group: info.group, waitMs: elapsed(asked, started) };
    if (started !== undefined) event.holdMs = elapsed(started);
    if (outcome?.kind === "settled") event.verdict = outcome.verdict;
    if (outcome?.kind === "failed") event.failed = outcome.phase;
    observer.groupEnd?.(event);
  }
}

const requestOfRun = new Map<string, string>();

export function runPipeline(
  pipeline: ResolvedPipeline,
  input: ContextInput,
  logger: Logger,
  observer: RunObserver = {},
  options: RunPipelineOptions = {},
): Promise<RunResult> {
  const inherited =
    input.requestId === undefined && input.parentRunId !== undefined ? requestOfRun.get(input.parentRunId) : undefined;
  const ctx = createContext(inherited === undefined ? input : { ...input, requestId: inherited });
  if (ctx.requestId === undefined) return execute(pipeline, input, ctx, logger, observer, options);
  requestOfRun.set(ctx.runId, ctx.requestId);
  return execute(pipeline, input, ctx, logger, observer, options).finally(() => requestOfRun.delete(ctx.runId));
}

async function execute(
  pipeline: ResolvedPipeline,
  input: ContextInput,
  initial: Context,
  logger: Logger,
  observer: RunObserver,
  options: RunPipelineOptions,
): Promise<RunResult> {
  let ctx = initial;
  const { runId, requestId } = initial;
  const descriptionsSoFar: StepDescription[] = [];
  const trace = (result: RunResult): RunResult => (requestId === undefined ? result : { ...result, requestId });
  const runStarted = performance.now();
  const runEvent: RunStartEvent = { runId, pipeline: pipeline.name, trigger: input.trigger, at: Date.now() };
  if (input.parentRunId !== undefined) runEvent.parentRunId = input.parentRunId;
  if (requestId !== undefined) runEvent.requestId = requestId;
  const run: RunFrame = {
    ids: runIds(runId, requestId, input.parentRunId, pipeline.name),
    trigger: input.trigger,
    logger,
    observer,
    validateOutput: options.validateOutput === true,
    stepLog: options.stepLog ?? "all",
  };
  observer.runStart?.(runEvent);
  let thrown = false;
  let thrownMessage: string | undefined;
  const finish = (result: RunResult): RunResult => {
    const end: RunEndEvent = {
      ...runEvent,
      ms: elapsed(runStarted),
      status: result.status,
      outcome: runOutcome(result, thrown),
    };
    if (result.code !== undefined) end.code = result.code;
    if (result.status >= 400 && result.retryable !== undefined) end.retryable = result.retryable;
    if (result.step !== undefined) end.step = result.step;
    const message = thrownMessage ?? (result.status < 400 ? undefined : result.error);
    if (message !== undefined) end.message = truncate(message);
    if (result.status >= 400 && result.details !== undefined) end.details = result.details;
    if (input.ip !== undefined) end.ip = input.ip;
    const identityId = identityIdOf(ctx);
    if (identityId !== undefined) end.identityId = identityId;
    observer.runEnd?.(end);
    return result;
  };
  const runOne = (step: ResolvedStep, currentCtx: Context): Promise<StepOutcome> =>
    runStep(step, currentCtx, run, descriptionsSoFar);
  const takeOutcome = (outcome: { kind: "err" | "throw"; result: RunResult; thrownMessage?: string }): RunResult => {
    if (outcome.kind === "throw") {
      thrown = true;
      thrownMessage = outcome.thrownMessage;
    }
    return outcome.result;
  };

  let i = 0;
  while (i < pipeline.steps.length) {
    const step = pipeline.steps[i]!;
    if (step.atomic === undefined) {
      const outcome = await runOne(step, ctx);
      if (outcome.kind === "ok") {
        ctx = outcome.ctx;
        i++;
        continue;
      }
      if (outcome.kind === "done") return finish(trace(outcome.result));
      return finish(trace(takeOutcome(outcome)));
    }

    const groupOrdinal = step.atomic;
    const groupSteps: ResolvedStep[] = [];
    let j = i;
    while (j < pipeline.steps.length && pipeline.steps[j]!.atomic === groupOrdinal) {
      groupSteps.push(pipeline.steps[j]!);
      j++;
    }
    const firstStepName = groupSteps[0]!.name;
    const lastStepName = groupSteps[groupSteps.length - 1]!.name;
    const { atomicScope } = options;
    if (atomicScope === undefined) {
      throw new Error(
        `pipeline "${pipeline.name}" step "${firstStepName}" is in an atomic group but no atomic scope was provided`,
      );
    }

    let runningStep = firstStepName;
    let groupCtx = ctx;
    let doneResult: RunResult | undefined;
    let cause: { kind: "err" | "throw"; result: RunResult; thrownMessage?: string } | undefined;

    const outcome = await runGroup(
      atomicScope,
      { pipeline: pipeline.name, group: groupOrdinal },
      observer,
      async () => {
        for (const s of groupSteps) {
          runningStep = s.name;
          const stepOutcome = await runOne(s, groupCtx);
          if (stepOutcome.kind === "ok") {
            groupCtx = stepOutcome.ctx;
            continue;
          }
          if (stepOutcome.kind === "done") {
            doneResult = stepOutcome.result;
            return "commit";
          }
          cause = stepOutcome;
          return "rollback";
        }
        return "commit";
      },
    );

    if (outcome.kind === "failed") {
      if (outcome.phase === "begin") {
        logByStatus(run, firstStepName, "atomic group could not begin", outcome.error);
        return finish(trace(errorResult(runId, firstStepName, outcome.error)));
      }
      if (outcome.phase === "timeout") {
        logger.error("atomic group timed out", lineData(run, runningStep, errorData(outcome.error)));
        return finish(trace(errorResult(runId, runningStep, outcome.error)));
      }
      if (outcome.phase === "commit") {
        logger.error("atomic group failed to commit", lineData(run, lastStepName, errorData(outcome.error)));
        return finish(trace(errorResult(runId, lastStepName, outcome.error)));
      }
      if (cause === undefined && outcome.original !== undefined)
        logger.error("atomic group failed to commit", lineData(run, lastStepName, errorData(outcome.original)));
      logger.error(
        "atomic group failed to roll back",
        lineData(run, cause?.result.step ?? lastStepName, errorData(outcome.error)),
      );
      if (cause !== undefined) return finish(trace(takeOutcome(cause)));
      const original = outcome.original ?? outcome.error;
      return finish(trace(errorResult(runId, lastStepName, original)));
    }

    if (outcome.verdict === "rollback") {
      if (cause !== undefined) return finish(trace(takeOutcome(cause)));
      const unexplained = failure("INTERNAL", "atomic group rolled back with no recorded cause");
      logger.error("atomic group rolled back", lineData(run, lastStepName, errorData(unexplained)));
      return finish(trace(errorResult(runId, lastStepName, unexplained)));
    }

    if (doneResult !== undefined) return finish(trace(doneResult));
    ctx = groupCtx;
    i = j;
  }

  const done: RunResult = { runId, status: 200 };
  if (ctx.result !== undefined) done.result = ctx.result;
  if (ctx.responseHeaders !== undefined) done.headers = ctx.responseHeaders;
  if (ctx.responseCookies !== undefined) done.cookies = ctx.responseCookies;
  return finish(trace(done));
}

function elapsed(since: number, until: number = performance.now()): number {
  return Math.round((until - since) * 100) / 100;
}
