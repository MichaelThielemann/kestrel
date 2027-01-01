import type { ZodTypeAny, output } from "zod";
import type { AtomicOutcome, AtomicScopeInfo, AtomicVerdict } from "./atomic.ts";
import type { StepFactory, StepMap } from "./context.ts";
import type { Contract } from "./defineContract.ts";
import type { Manifest } from "./describe.ts";
import type { Logger } from "./logger.ts";
import type { RunObserver, Unobserve } from "./observer.ts";
import type { Runner } from "./runner.ts";

/** Looking a contract up, plus the two ambient values every module needs. */
export interface ContractLookup {
  get<T>(contract: Contract<T>): T;
  find<T>(contract: Contract<T>): T | undefined;
  logger: Logger;
  root: string;
  /**
   * Epoch ms captured once at the very start of `boot()`, before any module's `setup()` runs, and
   * shared by every module's `setup()` call in this boot. Optional so a `Deps` built outside
   * `boot()` (a test double, an embedding host) still type-checks; code that needs a definite
   * instant falls back to `Date.now()`.
   */
  bootStartedAt?: number;
}

/** What `stop()` tells a module's `teardown`; a teardown after a failed boot or a check is told nothing. */
export interface TeardownOptions {
  /**
   * Milliseconds left of the shutdown deadline when this teardown begins, at least 1000. A module that waits for work
   * of its own gives that work up after this long and says so; core bounds no teardown itself.
   */
  timeoutMs: number;
}

/** What a module's `setup()` receives. */
export interface Deps extends ContractLookup {
  /**
   * The event triggers from `kestrel.config`, in configuration order. Available during `setup()`, i.e.
   * before the pipelines are resolved, so a `pipeline` named here is not yet known to exist; boot rejects an
   * unknown one afterwards.
   */
  eventTriggers: readonly EventEntry[];
  /**
   * True when this process is a start of the release on a copy of the data, beside the deployed app: `boot()` got
   * `localStart`. A module that starts work of its own, in `setup()`, in `attach()`, on a timer or in `teardown()`,
   * leaves everything it shares with the deployed app alone then: it writes nothing there, removes nothing and decides
   * nothing by what it reads there. Work that is due stays recorded in the store for the next start. Optional so a
   * `Deps` built outside `boot()` still type-checks; without it the start is an ordinary one.
   */
  localStart?: boolean;
}

export type JsonSchema = Record<string, unknown>;

/** A context key optionally followed by dotted sub-keys; a trailing "?" marks a conditional write. */
export type ContextPath = string;

/** What a step does outside the run's context; see {@link StepDescription.effect}. */
export type StepEffect = "none" | "read" | "write";

/** The values {@link StepEffect} takes. */
export const STEP_EFFECTS: readonly StepEffect[] = ["none", "read", "write"];

export interface StepDescription {
  summary: string;
  reads: readonly ContextPath[];
  writes: readonly ContextPath[];
  /**
   * What the step does outside the run's context. `none`: it touches nothing beyond the context and its module's
   * configuration. `read`: it reads state (stored data, files, the instance's own state, a remote system) and
   * changes none. `write`: it creates, changes or removes state, or makes something else do so: it emits or
   * relays an event, starts work, changes a remote system or counts the request towards a limit. Resolving a
   * session is a read, also where the lookup extends the session it found. A step without the field counts as
   * `write` wherever a reader needs to know; boot rejects any other value.
   */
  effect?: StepEffect;
  /**
   * `false`: the step writes `result` and may declare an `input` schema or a `409` error, yet stores no document,
   * as a step that only records bookkeeping about one does. A tool that looks for the steps that store a
   * document in a booted manifest leaves such a step out. `true`, and a step without the field, say nothing.
   * Boot refuses a value that is not a boolean with `invalid-store-flag`.
   */
  storesDocument?: boolean;
  input?: JsonSchema;
  /**
   * The context key that hands the judgement of `input.required` over to the step: in a run whose context holds the
   * key, the runner lets a body pass that lacks a required member of its top level, and the step itself refuses what
   * has to be refused. For a write whose missing member may stand for a stored value. Everything else in `input` is
   * checked as ever, and the OpenAPI output keeps marking the members required.
   */
  requiredUnless?: string;
  output?: JsonSchema;
  /** Merges into the currently active output schema (properties + required union) instead of replacing it; becomes the output if there was none yet. */
  extendsOutput?: JsonSchema;
  /** Like extendsOutput, but merges into `properties.items.items` of the active output when it is a list result; falls back to a root merge otherwise. Never applies to a step's `terminalOutput`. */
  extendsItems?: JsonSchema;
  /**
   * The complete shape of `result` when this step ends the run with `ctx.done()`. Not folded: no other
   * step's `output`, `extendsOutput` or `extendsItems` applies to it, and it does not apply to a run that
   * continues past this step. Required on every step that calls `ctx.done()`: a run that ends at a step
   * without it fails with `INTERNAL` in every mode. Boot cannot see the call, and the value is checked
   * against the schema only under `validateOutput`.
   */
  terminalOutput?: JsonSchema;
  query?: Record<string, JsonSchema>;
  /**
   * The query parameters of `query` a run must carry. The runner answers a run without one with `VALIDATION` before
   * the step runs (`details.problems: [{ path: "$.<name>", message: "is required" }]`), and the OpenAPI output marks
   * them required. Boot refuses a name that `query` does not declare, and a pipeline with a cron or event trigger
   * whose step lists one, unless an earlier step writes `query` or `query.<name>`. `undefined` and an empty list require nothing.
   */
  requiredQuery?: readonly string[] | undefined;
  errors?: Record<number, string>;
  security?: "required" | "optional";
  multipart?: boolean;
  binary?: boolean;
  /**
   * The step may run inside an atomic group: it writes only through the scoped `persistence@2` and has no
   * effect outside it, so a rollback undoes everything it did. It reaches nothing else, issues those calls
   * from its own async flow, starts no work it does not await and never runs another pipeline. It says
   * nothing about how long the step runs; a group holds the store's write lock for its whole duration.
   * Default: false.
   */
  atomicSafe?: boolean;
  /**
   * The data this step returns is also published where no access check applies, so every pipeline that runs
   * the step must let an anonymous caller through. `authz-roles` checks this when the instance is attached
   * and fails boot otherwise. Boot itself does not evaluate grants, and `authz@1` has no anonymous verdict:
   * another `authz@1` provider must perform the same check itself, or the flag goes unchecked.
   */
  anonymous?: "required";
  /**
   * The step only removes members from `result`: it adds none and changes no value it keeps. It declares
   * the step's write of `result`, and the folded output schema passes through it unchanged and stays the
   * answer of a caller the step leaves untouched. Under `validateOutput` the answer the step receives has
   * been checked against that schema by the step that wrote it, and the answer after it must be a
   * member-wise subset of it: no new member, no changed value, every array as long as before; a plain
   * object and one without a prototype count alike. A step after it is validated against the
   * full schema as usual. The core never evaluates the labels or the paths; a tool such as an OpenAPI
   * generator prints one answer per label from them.
   */
  narrows?: NarrowsDeclaration;
}

/** Where the items of a narrowed answer are, and which member paths each audience keeps of one item. */
export interface NarrowsDeclaration {
  /**
   * `item`: the answer is one item. `list`: the answer is `{ items, total }` and every element of `items`
   * is an item; `total` is kept. `array`: the answer is an array of items. `file`: the answer is a binary
   * file whose bytes, type and name are kept; its paths name response headers as `headers.<name>`.
   */
  shape: "item" | "list" | "array" | "file";
  /**
   * Per audience label, the member paths that audience keeps of one item: `name` keeps a member with
   * everything below it, `name.sub` keeps `name` holding only `sub`, `name[].sub` keeps the array `name`
   * whose elements hold only `sub`. Every member no path names is removed.
   */
  answers: Readonly<Record<string, readonly string[]>>;
}

type DescriptionOf<F> = F extends StepFactory ? (arg: string) => StepDescription : StepDescription;

export type StepDescriptions<T extends StepMap = StepMap> = {
  [K in keyof T & string]: DescriptionOf<T[K]>;
};

export interface EventEntry {
  event: string;
  pipeline: string;
}

/** `event` subscribes the module's own bus to the configured entries and returns the stop function the core calls on `stop()`. */
export interface ModuleTriggers<P> {
  event?(instance: P, entries: readonly EventEntry[], run: Runner, logger: Logger): () => void;
  /**
   * The names of the events the module holds in memory for the consumers that `start()` starts. A local start starts none,
   * so its boot report names them: they are lost with the process. A module that stores its events leaves this out.
   */
  undelivered?(instance: P): readonly string[];
}

/** Work a module does in the background while it already serves, such as building an index. */
export interface ModuleProgress {
  /** What the work brings about, in one or two words without a verb, such as `reference index`. */
  what: string;
  done: number;
  /** What `done` counts towards; 0 while it is not known yet. */
  total: number;
  /** The last attempt failed, and the module makes another one by itself. */
  failed?: true;
  /**
   * The module only compares what it serves with its sources, and so far refuses nothing. What reads such results in bulk may
   * wait for the end; the answer of `http.healthPath` leaves the entry out.
   */
  checking?: true;
}

/**
 * A module's own read of its instance state, synchronous and with no I/O: never the outcome of a
 * call, since a readiness probe must never depend on lock contention or an in-flight request.
 *
 * `ok: true` may carry an informational `note` (e.g. a pending action that does not affect
 * service) and, while the module still works on something in the background, its `progress`. `ok: false` names the `reason` and whether the process needs a restart before the
 * module can serve again; a module never reports transient contention (a busy lock, a retryable
 * timeout) through this hook.
 *
 * A count of failed work (a dead letter, a failed delivery) is never health: it does not stop this
 * instance from serving.
 */
export type ModuleHealth =
  { ok: true; note?: string; progress?: ModuleProgress } | { ok: false; reason: string; restartRequired: boolean };

/**
 * The aggregate health of a booted instance, over every module that declares `health()`; a module
 * without the hook is left out. While a run has been going for at least `longRunThresholdMs`,
 * `modules` also lists `{ module: "kestrel", ok: true, note }` naming each such pipeline and its run
 * time. `ok` is false if any listed module is not ok. `restartRequired` is
 * true if any listed module reports it. A hook that throws lists its module as
 * `{ ok: false, reason: "health() threw <ErrorName>; the server log has the error", restartRequired: false }`.
 */
export interface InstanceHealth {
  ok: boolean;
  restartRequired: boolean;
  modules: Array<{ module: string } & ModuleHealth>;
}

/** How long the calls of a module waited for their turn, counted from when the module was set up. */
export interface ModuleWaits {
  /** Every call that had to take a turn, also one that got it at once. */
  count: number;
  /** The calls of `count` that waited longer than 10 milliseconds. */
  over10Ms: number;
  /** The calls of `count` the module gave up on before their turn came. */
  timedOut: number;
  totalMs: number;
  /** The longest single wait. */
  maxMs: number;
}

/**
 * What a module that runs its calls one after another has spent since it was set up. Every number only ever grows, so
 * the difference of two readings is what a period cost. It counts calls and says nothing about who caused them.
 */
export interface ModuleUsage {
  /** How long the module's calls ran on the thread of the event loop, in milliseconds, without the time they waited. */
  busyMs: number;
  /** The waits of the calls outside an atomic group; the wait of a group for its scope is in {@link GroupEndEvent.waitMs}. */
  waits: ModuleWaits;
}

/** The read-only view of the booted instance a module's `attach` hook receives: the static manifest, the run observer registration, the aggregate health and the usage of the modules. */
export interface Introspection {
  describe: () => Manifest;
  observe: (observer: RunObserver) => Unobserve;
  /**
   * Aggregates every module's {@link ModuleHealth}, synchronously and with no I/O.
   *
   * A readiness probe should read `ok`: false means route no traffic here; this never depends on
   * lock contention or an in-flight call, because no module hook may report the outcome of one. A
   * liveness probe should read `restartRequired`: true means the process cannot recover on its own
   * and needs a restart, not a retry.
   */
  health: () => InstanceHealth;
  /**
   * The {@link ModuleUsage} of every module that declares `usage()`, synchronously and with no I/O; a module without the
   * hook, or whose hook throws or answers something else, is left out. Optional, so an `Introspection` built by hand still serves as one; the
   * core always provides it.
   */
  usage?: () => Array<{ module: string } & ModuleUsage>;
}

/** A condition a module found while it attached and reports as a boot warning; see {@link AttachContext.warn}. */
export interface ModuleWarningInput {
  /** A stable name of the check that found the condition, so a reader can tell the checks apart without parsing `message`. */
  check: string;
  /** What is wrong, why and what follows from it; the fix goes into `hint`. */
  message: string;
  /**
   * What to do about it, as one short imperative that may name a setting. A fix that can lose content names that first.
   * Left out when no fix is certain. It is in the log line, the manifest and what `insights.readManifest` answers, so it
   * names no credential, no account, no key of a store and no path of the server.
   */
  hint?: string;
  /** The pipeline the condition concerns, when it concerns one. */
  pipeline?: string;
  /**
   * Set when the instance is safe to start with the condition but not safe to deploy over production data: tooling that
   * checks a copy of a database, such as `kestrel check --db` and the update assistant, treats the warning as an error.
   * An operator accepts such a warning by its module, its `check` and its `message`, not its `hint`, so the text must be the same on
   * every start for the same condition: it must not carry a value that changes with the data, such as a count or a time.
   */
  stopsDeploy?: true;
  /**
   * Set when a project settles the condition only by giving something up, so that it is worth knowing and no fault: the
   * log carries it as information, and `kestrel check` lists it as a note, which fails no run. Not together with
   * `stopsDeploy`.
   */
  note?: true;
}

/** What a module's `attach` hook receives: the {@link Introspection} of the booted instance and the boot warning channel. */
export interface AttachContext extends Introspection {
  /**
   * Reports a non-fatal condition as a `module-warning` in `kestrel.warnings`, in `checkBoot()`'s warnings and
   * in the warnings of the manifest `describe()` returns, also one built earlier in the attach phase; the core
   * sets `module` to the calling module's name and logs the entry through `logger.warn`. Throws when called
   * after the attach phase ended. Optional, so an `Introspection` built by hand still serves as the argument
   * of `attach`; a module calls it as `kestrel.warn?.(…)`.
   */
  warn?(warning: ModuleWarningInput): void;
}

export type Detach = () => void;

export interface ModuleDefinition<N extends string = string, T extends StepMap = StepMap> {
  name: N;
  provides: readonly Contract<unknown>[];
  requires: readonly Contract<unknown>[];
  optional?: readonly Contract<unknown>[];
  /** Contracts whose provider is set up after this module. A declarer whose target's provider depends on it, directly or transitively, fails boot as a dependency cycle. */
  before?: readonly Contract<unknown>[];
  configSchema: ZodTypeAny;
  setup(config: unknown, deps: Deps): Promise<unknown>;
  steps?(instance: unknown): T;
  describe?(instance: unknown): StepDescriptions<T>;
  /**
   * The tables of the module's store that hold only instance state, with what is in them: each row comes from other
   * stored data, the configuration or the build, and the module writes it again after a start on an earlier state. A
   * rollback of an update discards them without a question. A table with a row that a person entered or decided is none,
   * and a table belongs to the module that creates it: one that two modules name is the boot error `table-named-twice`.
   */
  instanceState?: Readonly<Record<string, string>>;
  /** Events the module raises on its own through `events@1`, outside any `events.emit` step. */
  emits?: readonly string[];
  /**
   * Events the module raises on its own whose names depend on its config, computed from the parsed config. Boot,
   * the manifest and the event-trigger warning count them together with `emits`; a module declaring this is set up
   * after the event delivery hook, like one with a non-empty `emits`.
   */
  emitsFromConfig?(config: unknown): readonly string[];
  triggers?: ModuleTriggers<unknown>;
  /** Runs once at the end of boot, after every module is set up and every pipeline resolved; a returned function runs on `stop()`. */
  attach?(instance: unknown, kestrel: AttachContext): Detach | void;
  /**
   * Resolves once the work on the stored data that the module goes on with beside the running server is done, such as a
   * conversion, and rejects when it failed or waits for another attempt. Only a local start waits for it before `boot()`
   * resolves, so that the copy of the data it runs on holds the whole result; any other start answers requests meanwhile.
   *
   * It answers the names of all tables in which that work changed, added or removed a row in this start, and when it
   * recorded a storage version of the module, all tables that version is about, also those it left as they were. An update
   * brings exactly these tables of the copy, with that version, into the database it goes live with, so that the live start
   * finds the work done. So none of their rows may depend on a file, an event, an address or a secret of
   * the copy's start, which the live start does not have, and none of them is a table of another module or of
   * `instanceState`. An event the work raises through a bus without a queue, such as `events-direct`, is lost with the
   * copy's start, since the live start finds the work done and does not raise it again; the update names such events. With
   * `events-queue` the row of the event is a change that no module names, so the live start does the work itself.
   */
  settled?(instance: unknown): Promise<readonly string[]>;
  /**
   * Runs once at the start of `stop()`, synchronously, before the in-flight runs drain, in reverse
   * boot order. A module stops starting new work of its own here (claiming queued jobs, polling) and
   * lets work already started finish; what it holds open is closed later in `teardown`. A hook that
   * throws is logged and does not hold up the shutdown.
   */
  quiesce?(instance: unknown): void;
  teardown?(instance: unknown, options?: TeardownOptions): void | Promise<void>;
  /** Wraps an atomic group of a pipeline in one all-or-nothing scope of this module's store. At most one loaded module may declare it. */
  atomicScope?(instance: unknown, info: AtomicScopeInfo, body: () => Promise<AtomicVerdict>): Promise<AtomicOutcome>;
  /** Reads the instance's own state, synchronously and with no I/O, for {@link Kestrel.health}. A module without this hook is left out of the aggregate. */
  health?(instance: unknown): ModuleHealth;
  /** Reads the counters of a module that runs its calls one after another, synchronously and with no I/O, for {@link Kestrel.usage}. */
  usage?(instance: unknown): ModuleUsage;
}

type WithSteps<P, T extends StepMap> = { steps(instance: P): T; describe(instance: P): StepDescriptions<T> };
type WithoutSteps = { steps?: never; describe?: never };

export type ModuleInput<N extends string, S extends ZodTypeAny, P, T extends StepMap> = {
  name: N;
  provides: readonly Contract<unknown>[];
  requires: readonly Contract<unknown>[];
  optional?: readonly Contract<unknown>[];
  before?: readonly Contract<unknown>[];
  configSchema: S;
  setup(config: output<S>, deps: Deps): Promise<P>;
  instanceState?: Readonly<Record<string, string>>;
  emits?: readonly string[];
  emitsFromConfig?(config: output<S>): readonly string[];
  triggers?: ModuleTriggers<P>;
  attach?(instance: P, kestrel: AttachContext): Detach | void;
  settled?(instance: P): Promise<readonly string[]>;
  quiesce?(instance: P): void;
  teardown?(instance: P, options?: TeardownOptions): void | Promise<void>;
  atomicScope?(instance: P, info: AtomicScopeInfo, body: () => Promise<AtomicVerdict>): Promise<AtomicOutcome>;
  health?(instance: P): ModuleHealth;
  usage?(instance: P): ModuleUsage;
} & (WithSteps<P, T> | WithoutSteps);

export function defineModule<const N extends string, S extends ZodTypeAny, P, T extends StepMap = Record<never, never>>(
  def: ModuleInput<N, S, P, T>,
): ModuleDefinition<N, T> {
  if (!/^[a-z0-9-]+\/[a-z0-9-]+$/.test(def.name)) {
    throw new Error(`defineModule: name "${def.name}" must look like "<module>/<submodule>"`);
  }
  return def;
}

export function stepPrefix(moduleName: string): string {
  return moduleName.split("/")[0] ?? moduleName;
}
