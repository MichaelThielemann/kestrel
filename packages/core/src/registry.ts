import { isStepFactory, type Step, type StepFactory, type StepMap } from "./context.ts";
import { STEP_EFFECTS, type StepDescription, type StepDescriptions } from "./defineModule.ts";
import { KestrelBootError, isKestrelBootError, type BootErrorCode } from "./errors.ts";
import { throwSink, type Sink } from "./sink.ts";
import { CONTEXT_KEYS } from "./writes.ts";

export interface ResolvedStep {
  name: string;
  fn: Step;
  description: StepDescription;
  /** The 1-based ordinal of the atomic group this step belongs to; absent outside a group. Steps of one group are consecutive. */
  atomic?: number;
}

export interface RegisteredStep {
  name: string;
  owner: string;
  factory: boolean;
  describe: StepDescriptions[string];
}

/** The read side of the step registry a booted `Kestrel` exposes; registration itself is a boot-time-only operation. */
export interface Steps {
  has(name: string): boolean;
  names(): string[];
  owner(name: string): string | undefined;
  list(): RegisteredStep[];
  /** Resolves one pipeline step spec. Every problem, including a step factory or `describe()` that throws, is thrown as a `KestrelBootError`. */
  resolve(spec: string, owner?: string): ResolvedStep;
}

const SET_BY_THE_RUN = [...CONTEXT_KEYS, "fail", "done"];
const CONTEXT_KEY = /^[a-zA-Z][A-Za-z0-9]*$/;
const CONTEXT_PATH = /^[a-zA-Z][A-Za-z0-9]*(\.[A-Za-z0-9_-]+)*\??$/;

/** The argument a factory step's describe() sees when no pipeline supplies one. */
export const PLACEHOLDER_ARG = "<arg>";

function stepKeys(steps: StepMap): string[] {
  const keys = new Set<string>();
  let obj: object | null = steps;
  while (obj && obj !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (key !== "constructor") keys.add(key);
    }
    obj = Reflect.getPrototypeOf(obj);
  }
  return [...keys];
}

function validPath(path: string): boolean {
  return CONTEXT_PATH.test(path.split(PLACEHOLDER_ARG).join("arg"));
}

function checkDescription(sink: Sink, owner: string, name: string, description: StepDescription): boolean {
  let ok = true;
  for (const path of description.reads) {
    if (validPath(path)) continue;
    sink.fail(
      "invalid-read-path",
      owner,
      `step "${name}" declares an invalid read path "${path}"; use member names joined by dots`,
      { step: name, path },
    );
    ok = false;
  }
  for (const path of description.writes) {
    if (validPath(path)) continue;
    sink.fail(
      "invalid-write-path",
      owner,
      `step "${name}" declares an invalid write path "${path}"; use member names joined by dots`,
      { step: name, path },
    );
    ok = false;
  }
  for (const key of description.requiredQuery ?? []) {
    if (description.query !== undefined && Object.hasOwn(description.query, key)) continue;
    sink.fail(
      "describe-shape",
      owner,
      `step "${name}" declares the query parameter "${key}" required, which its query does not declare`,
      { step: name },
    );
    ok = false;
  }
  const requiredUnless: unknown = description.requiredUnless;
  if (requiredUnless !== undefined) {
    const isKey = typeof requiredUnless === "string" && CONTEXT_KEY.test(requiredUnless);
    const isHeld = SET_BY_THE_RUN.some((key) => key === requiredUnless);
    if (!isKey || isHeld || description.input === undefined) {
      const cause = isHeld
        ? "which a run holds without a step having set it; write a key an earlier step sets"
        : isKey
          ? "without an input whose required members it could waive"
          : "which is no context key; write the name of the key alone";
      sink.fail(
        "describe-shape",
        owner,
        `step "${name}" declares requiredUnless ${JSON.stringify(requiredUnless)} ${cause}`,
        { step: name },
      );
      ok = false;
    }
  }
  const effect: unknown = description.effect;
  if (effect !== undefined && !STEP_EFFECTS.some((value) => value === effect)) {
    sink.fail(
      "invalid-effect",
      owner,
      `step "${name}" declares effect ${JSON.stringify(effect)}; write "none", "read" or "write"`,
      { step: name },
    );
    ok = false;
  }
  const storesDocument: unknown = description.storesDocument;
  if (storesDocument !== undefined && typeof storesDocument !== "boolean") {
    sink.fail(
      "invalid-store-flag",
      owner,
      `step "${name}" declares storesDocument ${JSON.stringify(storesDocument)}; write true or false`,
      { step: name },
    );
    ok = false;
  }
  return ok;
}

type Entry =
  | { owner: string; factory: false; fn: Step; describe: StepDescription }
  | { owner: string; factory: true; fn: StepFactory; describe: StepDescriptions[string] };

export class StepRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly unregistered = new Set<string>();

  /**
   * Registers every step of one module. Given a collecting sink, a problem with one step (not a
   * function, a duplicate name, a missing or malformed `describe()` entry, an invalid path) skips
   * only that step and keeps registering the others; the default sink throws on the first one.
   */
  register(
    owner: string,
    prefix: string,
    steps: StepMap,
    descriptions: StepDescriptions = {},
    sink: Sink = throwSink(),
  ): void {
    for (const key of stepKeys(steps)) {
      const fn = steps[key];
      const name = `${prefix}.${key}`;
      if (typeof fn !== "function") {
        sink.fail("step-not-function", owner, `step "${name}" is not a function`, { step: name });
        this.unregistered.add(name);
        continue;
      }
      const existing = this.entries.get(name);
      if (existing) {
        sink.fail("step-registered-twice", owner, `step "${name}" is already registered by ${existing.owner}`, {
          step: name,
        });
        continue;
      }
      const describe = descriptions[key];
      if (describe === undefined) {
        sink.fail("step-undescribed", owner, `step "${name}" has no describe() entry`, { step: name });
        this.unregistered.add(name);
        continue;
      }
      if (typeof describe === "function") {
        if (!isStepFactory(fn)) {
          sink.fail(
            "describe-shape",
            owner,
            `step "${name}" takes no argument but its describe() entry is a function`,
            { step: name },
          );
          this.unregistered.add(name);
          continue;
        }
        let placeholder: StepDescription;
        try {
          placeholder = describe(PLACEHOLDER_ARG);
        } catch (err) {
          sink.fail(
            "describe-threw",
            owner,
            `step "${name}" describe() threw for the placeholder argument "${PLACEHOLDER_ARG}": ${err instanceof Error ? err.message : String(err)}`,
            { step: name },
          );
          this.unregistered.add(name);
          continue;
        }
        if (!checkDescription(sink, owner, name, placeholder)) {
          this.unregistered.add(name);
          continue;
        }
        this.entries.set(name, { owner, factory: true, fn, describe });
      } else {
        if (!checkDescription(sink, owner, name, describe)) {
          this.unregistered.add(name);
          continue;
        }
        this.entries.set(
          name,
          isStepFactory(fn) ? { owner, factory: true, fn, describe } : { owner, factory: false, fn, describe },
        );
      }
    }
    for (const key of Object.keys(descriptions)) {
      if (!(key in steps))
        sink.fail("describe-unknown-step", owner, `describe() names step "${prefix}.${key}" which does not exist`, {
          step: `${prefix}.${key}`,
        });
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Every step name a `register()` call tried and failed to register, and so never resolves -- a pipeline referencing one fails with `unknown-step` for a reason already reported once, at registration. */
  failedToRegister(name: string): boolean {
    return this.unregistered.has(name);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  owner(name: string): string | undefined {
    return this.entries.get(name)?.owner;
  }

  list(): RegisteredStep[] {
    return [...this.entries].map(([name, e]) => ({ name, owner: e.owner, factory: e.factory, describe: e.describe }));
  }

  resolve(spec: string, owner = "pipeline"): ResolvedStep {
    const resolved = this.tryResolve(spec, owner);
    if (resolved instanceof KestrelBootError) throw resolved;
    return resolved;
  }

  /** `resolve()` that returns its problem instead of throwing it. A step factory or a factory step's `describe()` that throws becomes a problem naming the step and the module that registered it, with the code of a thrown `KestrelBootError` or else `step-argument` or `describe-threw`. */
  tryResolve(spec: string, owner = "pipeline"): ResolvedStep | KestrelBootError {
    const colon = spec.indexOf(":");
    const name = colon === -1 ? spec : spec.slice(0, colon);
    const arg = colon === -1 ? undefined : spec.slice(colon + 1);
    const entry = this.entries.get(name);
    if (!entry) return new KestrelBootError(owner, `unknown step "${name}"`, "unknown-step");
    if (arg === undefined) {
      if (entry.factory) {
        const { summary } = typeof entry.describe === "function" ? entry.describe(PLACEHOLDER_ARG) : entry.describe;
        return new KestrelBootError(
          owner,
          `step "${name}" requires an argument; write "${name}:${PLACEHOLDER_ARG}" (${summary})`,
          "step-argument",
        );
      }
      return { name: spec, fn: entry.fn, description: entry.describe };
    }
    if (arg === "") return new KestrelBootError(owner, `step "${name}" has an empty argument`, "step-argument");
    if (!entry.factory)
      return new KestrelBootError(owner, `step "${name}" does not accept an argument`, "step-argument");
    const built = attempt(() => entry.fn(arg));
    if (!built.ok)
      return new KestrelBootError(
        owner,
        `module "${entry.owner}" could not build step "${spec}": ${built.reason}`,
        built.code ?? "step-argument",
      );
    if (typeof built.value !== "function")
      return new KestrelBootError(
        owner,
        `step "${name}" returned ${typeof built.value} instead of a step`,
        "step-not-function",
      );
    const describe = entry.describe;
    if (typeof describe !== "function") return { name: spec, fn: built.value, description: describe };
    const described = attempt(() => describe(arg));
    if (!described.ok)
      return new KestrelBootError(
        owner,
        `module "${entry.owner}"'s describe() threw for step "${spec}": ${described.reason}`,
        described.code ?? "describe-threw",
      );
    return (
      firstPathProblem(entry.owner, spec, described.value) ?? {
        name: spec,
        fn: built.value,
        description: described.value,
      }
    );
  }
}

function attempt<T>(fn: () => T): { ok: true; value: T } | { ok: false; reason: string; code?: BootErrorCode } {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    if (isKestrelBootError(err)) return { ok: false, reason: err.reason, code: err.code };
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function firstPathProblem(owner: string, name: string, description: StepDescription): KestrelBootError | undefined {
  let problem: KestrelBootError | undefined;
  const sink: Sink = {
    collecting: true,
    fail(code, problemOwner, reason) {
      problem ??= new KestrelBootError(problemOwner, reason, code);
    },
  };
  checkDescription(sink, owner, name, description);
  return problem;
}
