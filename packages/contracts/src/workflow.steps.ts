import { defineStepSet } from "./helpers/stepSet.ts";

const STEP_NAMES = [
  "workflow.guard",
  "workflow.apply",
  "workflow.status",
  "workflow.history",
  "workflow.schedule",
  "workflow.unschedule",
  "workflow.emitDue",
  "workflow.applyScheduled",
  "workflow.remove",
  "workflow.reassignActor",
] as const;

/** The name of a step of {@link WORKFLOW_STEPS}. */
export type WorkflowStepName = (typeof STEP_NAMES)[number];

/**
 * The steps every `workflow@1` provider registers, so pipelines wired by name run on any provider. Each step takes
 * the collection as its argument (`workflow.apply:pages?transition=publish`); `emitDue` and `reassignActor` take none.
 */
export const WORKFLOW_STEPS = defineStepSet({ id: "workflow", prefix: "workflow", steps: STEP_NAMES });

/**
 * What a step of {@link WORKFLOW_STEPS} declares in its `describe()`: the context paths it reads and writes, and the
 * names of its step-argument keys, query parameters and body fields. A trailing `?` marks an optional entry.
 */
export interface WorkflowStepAccess {
  reads: readonly string[];
  writes: readonly string[];
  /** Keys after the collection in the step argument, e.g. `transition` in `workflow.apply:pages?transition=publish`. */
  args: readonly string[];
  /** Keys of the step's `query` description. */
  query: readonly string[];
  /** Properties of the step's `input` schema. */
  input: readonly string[];
}

/**
 * What each step of {@link WORKFLOW_STEPS} reads, writes and accepts. A provider's `describe()` declares exactly these
 * paths and names; query parameters and body fields stay in `query` and `input`, never in `reads`.
 *
 * - `guard`: before every content write of the collection; refuses a status change, or replaces the status in
 *   `payload` where a restore or an import (`origin=import`) keeps it. With `origin=import` in a run whose
 *   `transferJob` is a migration, a new document keeps the file's status only when it is the initial state or
 *   `identity` holds the permission of a transition into it, and every status not kept is reported through
 *   `transferJob`. With `origin=trash`, which guards the write that puts a document or a translation back from the
 *   trash, the stored status is kept only when it is the initial state or `identity` holds the permission of a
 *   transition into it, else the document starts in the initial state. It declares the reads of `identity` and
 *   `transferJob` only with `origin=import` or `origin=trash`, the arguments under which it reads them. Before a translation removal it runs as `write=removeTranslation` and refuses to remove a locale in
 *   the live state.
 * - `apply`: runs one transition for the caller in `identity`; `result` is the updated document plus `_workflow`,
 *   the `HistoryEntry` written. A stored `updatedAt` other than `expectedUpdatedAt` is refused as stale.
 * - `status`, `history`: `result` is a `WorkflowStatus` or a `Page<HistoryEntry>`.
 * - `schedule`, `unschedule`: `result` is a `WorkflowSchedule` or `{ removed: boolean }`.
 * - `emitDue`: cron only; raises `workflow.due` once per due schedule.
 * - `applyScheduled`: event only; runs the transition of the schedule in `payload` without a caller.
 * - `remove`: after the content step that deletes the document or a translation; drops its history and schedules.
 * - `reassignActor`: on `user.deleted`; rewrites the account in `params.id` or the event's `id` in history and
 *   schedules to the `verifiedUser` a preceding step checked, or to the anonymous actor.
 */
export const WORKFLOW_STEP_ACCESS = {
  "workflow.guard": { reads: ["params.id?", "params.locale?", "payload", "revisionParent?", "identity?", "transferJob?"], writes: ["payload?"], args: ["origin?", "write?"], query: ["locale?"], input: [] },
  "workflow.apply": { reads: ["params.id", "identity"], writes: ["result"], args: ["transition"], query: ["locale?", "expectedUpdatedAt?"], input: ["comment?"] },
  "workflow.status": { reads: ["params.id", "identity"], writes: ["result"], args: [], query: ["locale?"], input: [] },
  "workflow.history": { reads: ["params.id"], writes: ["result"], args: [], query: ["locale?", "limit?", "offset?"], input: [] },
  "workflow.schedule": { reads: ["params.id", "identity"], writes: ["result"], args: ["transition"], query: ["locale?"], input: ["at"] },
  "workflow.unschedule": { reads: ["params.id"], writes: ["result"], args: ["transition"], query: ["locale?"], input: [] },
  "workflow.emitDue": { reads: [], writes: ["result"], args: [], query: [], input: [] },
  "workflow.applyScheduled": { reads: ["payload"], writes: ["result"], args: [], query: [], input: [] },
  "workflow.remove": { reads: ["params.id", "params.locale?"], writes: [], args: [], query: ["locale?"], input: [] },
  "workflow.reassignActor": { reads: ["params.id", "payload", "verifiedUser"], writes: ["result"], args: [], query: [], input: [] },
} as const satisfies Readonly<Record<WorkflowStepName, WorkflowStepAccess>>;
