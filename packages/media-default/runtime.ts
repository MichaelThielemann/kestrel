import type { Env, State } from "./env.ts";
import { createRows } from "./rows.ts";
import { createLocations } from "./locations.ts";
import { createClaims } from "./claims.ts";
import { createHolds } from "./holds.ts";
import { createCopies } from "./copies.ts";
import { createRemoval } from "./removal.ts";
import { createUploads } from "./uploads.ts";
import { createReplace } from "./replace.ts";
import { createReads } from "./reads.ts";
import { createTrash } from "./trash.ts";
import { createEditing } from "./editing.ts";
import { createUpdating } from "./updating.ts";
import { createMaintenance } from "./maintenance.ts";
import { createLifecycle } from "./lifecycle.ts";

/** The shared run state and the groups of functions that make up one images instance; a group reaches the others through `rt` when it runs, never while it is created. */
export class Runtime {
  readonly env: Env;
  readonly state: State;
  readonly rows: ReturnType<typeof createRows>;
  readonly locations: ReturnType<typeof createLocations>;
  readonly claims: ReturnType<typeof createClaims>;
  readonly holds: ReturnType<typeof createHolds>;
  readonly copies: ReturnType<typeof createCopies>;
  readonly removal: ReturnType<typeof createRemoval>;
  readonly uploads: ReturnType<typeof createUploads>;
  readonly replacement: ReturnType<typeof createReplace>;
  readonly reads: ReturnType<typeof createReads>;
  readonly trash: ReturnType<typeof createTrash>;
  readonly editing: ReturnType<typeof createEditing>;
  readonly updating: ReturnType<typeof createUpdating>;
  readonly maintenance: ReturnType<typeof createMaintenance>;
  readonly lifecycle: ReturnType<typeof createLifecycle>;

  constructor(prepared: { env: Env; state: State }) {
    this.env = prepared.env;
    this.state = prepared.state;
    this.rows = createRows(this);
    this.locations = createLocations(this);
    this.claims = createClaims(this);
    this.holds = createHolds(this);
    this.copies = createCopies(this);
    this.removal = createRemoval(this);
    this.uploads = createUploads(this);
    this.replacement = createReplace(this);
    this.reads = createReads(this);
    this.trash = createTrash(this);
    this.editing = createEditing(this);
    this.updating = createUpdating(this);
    this.maintenance = createMaintenance(this);
    this.lifecycle = createLifecycle(this);
  }
}
