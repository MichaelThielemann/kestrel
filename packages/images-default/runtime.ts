import type { Env, State } from "./env.ts";
import { createEngine } from "./engine.ts";
import { createLeases } from "./leases.ts";

/** The shared run state and the groups of functions that make up one images instance; a group reaches the others through `rt` when it runs, never while it is created. */
export class Runtime {
  readonly env: Env;
  readonly state: State;
  readonly engine: ReturnType<typeof createEngine>;
  readonly leases: ReturnType<typeof createLeases>;

  constructor(prepared: { env: Env; state: State }) {
    this.env = prepared.env;
    this.state = prepared.state;
    this.engine = createEngine(this);
    this.leases = createLeases(this);
  }
}
