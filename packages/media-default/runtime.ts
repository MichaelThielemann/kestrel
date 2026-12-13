import type { Env, State } from "./env.ts";
import { createRows } from "./rows.ts";
import { createEngine } from "./engine.ts";

/** The shared run state and the groups of functions that make up one images instance; a group reaches the others through `rt` when it runs, never while it is created. */
export class Runtime {
  readonly env: Env;
  readonly state: State;
  readonly rows: ReturnType<typeof createRows>;
  readonly engine: ReturnType<typeof createEngine>;

  constructor(prepared: { env: Env; state: State }) {
    this.env = prepared.env;
    this.state = prepared.state;
    this.rows = createRows(this);
    this.engine = createEngine(this);
  }
}
