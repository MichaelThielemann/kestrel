import type { Env, State } from "./env.ts";
import { createLeases } from "./leases.ts";
import { createStore } from "./store.ts";
import { createCopies } from "./copies.ts";
import { createRendering } from "./rendering.ts";
import { createPlanning } from "./planning.ts";
import { createRemoval } from "./removal.ts";
import { createSync } from "./sync.ts";
import { createAdmin } from "./admin.ts";
import { createServing } from "./serving.ts";
import { createPublicCopy } from "./publicCopy.ts";
import { createEngine } from "./engine.ts";

/** The shared run state and the groups of functions that make up one images instance; a group reaches the others through `rt` when it runs, never while it is created. */
export class Runtime {
  readonly env: Env;
  readonly state: State;
  readonly leases: ReturnType<typeof createLeases>;
  readonly store: ReturnType<typeof createStore>;
  readonly copies: ReturnType<typeof createCopies>;
  readonly rendering: ReturnType<typeof createRendering>;
  readonly planning: ReturnType<typeof createPlanning>;
  readonly removal: ReturnType<typeof createRemoval>;
  readonly sync: ReturnType<typeof createSync>;
  readonly admin: ReturnType<typeof createAdmin>;
  readonly serving: ReturnType<typeof createServing>;
  readonly publicCopy: ReturnType<typeof createPublicCopy>;
  readonly engine: ReturnType<typeof createEngine>;

  constructor(prepared: { env: Env; state: State }) {
    this.env = prepared.env;
    this.state = prepared.state;
    this.leases = createLeases(this);
    this.store = createStore(this);
    this.copies = createCopies(this);
    this.rendering = createRendering(this);
    this.planning = createPlanning(this);
    this.removal = createRemoval(this);
    this.sync = createSync(this);
    this.admin = createAdmin(this);
    this.serving = createServing(this);
    this.publicCopy = createPublicCopy(this);
    this.engine = createEngine(this);
  }
}
