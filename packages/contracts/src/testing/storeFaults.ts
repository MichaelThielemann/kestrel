import { AsyncLocalStorage } from "node:async_hooks";
import type { AtomicOutcome, AtomicScope, AtomicVerdict } from "@michaelthielemann/kestrel/atomic";
import { BLOBSTORE, type Blobstore } from "../blobstore.ts";
import { err, failure } from "../errors.ts";
import { PERSISTENCE, type Persistence } from "../persistence2.ts";

/**
 * How a store fails:
 *
 * - `refused`: the call answers an error and has no effect.
 * - `kept`: the call takes effect and answers an error, as when the answer is lost.
 * - `dead`: the process ends before the call. Neither this call nor a later one of the same {@link StoreFaults} has an
 *   effect or an answer, and an atomic group still open is rolled back.
 * - `late`: the call answers an error and takes effect when the test calls {@link StoreFaults.land}, as when a store
 *   completes an upload after the client gave up.
 *
 * `kept` and `late` do the same as `refused` to a call that only reads, and `late` the same to a commit.
 */
export type FaultKind = "refused" | "kept" | "dead" | "late";

/** One counted call to a store. */
export interface StoreCall {
  store: "persistence" | "blobstore";
  /** The method of the contract, or `commit` for the end of an atomic group whose steps all succeeded. */
  method: string;
  /** The collection or the key the call names; the pipeline for a `commit`. */
  target: string;
  /** Whether an atomic group was open around the call. */
  inGroup: boolean;
}

/** The call to fail, counted from 1, and how. */
export interface Fault {
  call: number;
  kind: FaultKind;
}

export interface WrapOptions {
  /** Replaces the methods of the given store instead of answering a second handle on it, for a store a booted application already holds. */
  inPlace?: boolean;
}

/**
 * The stores of one process, which count every call and make one of them fail. A process started after a `dead` one
 * runs on the unwrapped stores or on stores of its own `StoreFaults`.
 */
export interface StoreFaults {
  /** A handle on `db` that counts and fails calls. With a `scope` on `db`, a failed call inside a group that is rolled back has no effect, whatever its kind, and the commit counts as a call. */
  persistence<T extends Persistence>(db: T, options?: WrapOptions): T;
  /** A handle on `blobs` that counts and fails calls. */
  blobstore<T extends Blobstore>(blobs: T, options?: WrapOptions): T;
  /** Starts to count at 1, and to fail the call `fault` names. Without `fault` it only counts. */
  arm(fault?: Fault): void;
  /** Stops to count and to fail. A `dead` process stays dead. */
  disarm(): void;
  /** The calls since `arm`, in their order. */
  readonly calls: readonly StoreCall[];
  /** The call that failed, once it was reached. */
  readonly hit: StoreCall | undefined;
  /** Whether a `dead` call was reached. Code under test that acts outside the stores, such as an event double, does nothing from then on. */
  readonly dead: boolean;
  /** Settles when a `dead` call is reached. */
  readonly died: Promise<void>;
  /** Lets a `late` call take effect, and answers whether there was one: not when its atomic group was rolled back, nor a second time. */
  land(): Promise<boolean>;
}

interface Group {
  name: string;
  rolledBack: boolean;
}

type Method = (...args: unknown[]) => Promise<unknown>;

const WRITES: ReadonlySet<string> = new Set([
  "ensureCollection",
  "createOne",
  "createMany",
  "updateOne",
  "updateMany",
  "deleteOne",
  "deleteMany",
  "writeUndeclared",
  "put",
  "remove",
  "move",
  "commit",
]);

const never = <T>(): Promise<T> => new Promise<T>(() => {});

/** Whether `kind` does something else to `call` than `refused` does. */
export function isDistinctFault({ method }: StoreCall, kind: FaultKind): boolean {
  if (kind === "late") return WRITES.has(method) && method !== "commit";
  return kind !== "kept" || WRITES.has(method);
}

function isMethod(value: unknown): value is Method {
  return typeof value === "function";
}

function isScope(value: unknown): value is AtomicScope {
  return typeof value === "function";
}

function withMembers<T extends object>(target: T, members: ReadonlyMap<PropertyKey, unknown>, inPlace: boolean): T {
  if (inPlace) {
    for (const [name, member] of members) Reflect.set(target, name, member);
    return target;
  }
  return new Proxy(target, {
    get: (from, name) => (members.has(name) ? members.get(name) : (Reflect.get(from, name) as unknown)),
  });
}

/** The stores of one process whose calls a test counts and fails. An injected failure is always an `Err` with `TRANSIENT`, since a store never rejects; what a store throws for a wiring error passes unchanged. */
export function createStoreFaults(): StoreFaults {
  const groups = new AsyncLocalStorage<Group>();
  let armed = false;
  let fault: Fault | undefined;
  let calls: StoreCall[] = [];
  let hit: StoreCall | undefined;
  let dead = false;
  let die = (): void => {};
  const died = new Promise<void>((resolve) => {
    die = () => {
      dead = true;
      resolve();
    };
  });
  let waiting: { take: () => Promise<unknown>; group: Group | undefined } | undefined;

  const count = (store: StoreCall["store"], method: string, target: unknown): FaultKind | undefined => {
    if (!armed) return undefined;
    const call: StoreCall = {
      store,
      method,
      target: typeof target === "string" ? target : "",
      inGroup: groups.getStore() !== undefined,
    };
    calls.push(call);
    if (calls.length !== fault?.call) return undefined;
    hit = call;
    return fault.kind;
  };
  const injected = (store: StoreCall["store"], method: string) =>
    failure("TRANSIENT", `${store}: ${method} did not succeed (injected)`);

  const counted =
    (store: StoreCall["store"], method: string, real: Method): Method =>
    async (...args) => {
      if (dead) return never();
      const kind = count(store, method, args[0]);
      if (kind === "dead") {
        die();
        return never();
      }
      if (kind === undefined) {
        const answer = await real(...args);
        return dead ? never() : answer;
      }
      if (kind === "kept" && WRITES.has(method)) await real(...args);
      if (kind === "late" && WRITES.has(method)) {
        const kept = structuredClone(args);
        waiting = { take: () => real(...kept), group: groups.getStore() };
      }
      return err(injected(store, method));
    };

  const scoped =
    (real: AtomicScope): AtomicScope =>
    async (info, body) => {
      if (dead) return never();
      const group: Group = { name: info.pipeline, rolledBack: false };
      let commitFault: FaultKind | undefined;
      const ended = async (): Promise<AtomicVerdict> => {
        const verdict = await Promise.race([body(), died.then(() => "rollback" as const)]);
        if (dead || verdict === "rollback") return "rollback";
        commitFault = count("persistence", "commit", info.pipeline);
        if (commitFault === "dead") die();
        return commitFault === undefined || commitFault === "kept" ? "commit" : "rollback";
      };
      let outcome: AtomicOutcome | undefined;
      try {
        outcome = await real(info, () => groups.run(group, ended));
      } finally {
        group.rolledBack = outcome?.kind !== "settled" || outcome.verdict === "rollback";
      }
      if (dead) return never();
      return commitFault === undefined || outcome.kind === "failed"
        ? outcome
        : { kind: "failed", phase: "commit", error: injected("persistence", "commit") };
    };

  const wrapped = <T extends object>(
    store: StoreCall["store"],
    target: T,
    methods: readonly string[],
    options: WrapOptions | undefined,
  ): T => {
    const members = new Map<PropertyKey, unknown>();
    for (const method of methods) {
      const real: unknown = Reflect.get(target, method);
      if (isMethod(real)) members.set(method, counted(store, method, real.bind(target)));
    }
    const scope: unknown = Reflect.get(target, "scope");
    if (store === "persistence" && isScope(scope)) members.set("scope", scoped(scope.bind(target)));
    return withMembers(target, members, options?.inPlace === true);
  };

  return {
    persistence: (db, options) => wrapped("persistence", db, PERSISTENCE.methods, options),
    blobstore: (blobs, options) => wrapped("blobstore", blobs, BLOBSTORE.methods, options),
    arm(next) {
      armed = true;
      fault = next;
      calls = [];
      hit = undefined;
      waiting = undefined;
    },
    disarm() {
      armed = false;
    },
    get calls() {
      return calls;
    },
    get hit() {
      return hit;
    },
    get dead() {
      return dead;
    },
    died,
    async land() {
      const landing = waiting;
      waiting = undefined;
      if (landing === undefined || landing.group?.rolledBack === true) return false;
      await landing.take();
      return true;
    },
  };
}
