import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { KestrelError, Result } from "./errors.ts";
import type { Page } from "./query.ts";

export type { Page } from "./query.ts";

/** Who acted. A signed-in account has an id; a run without one (a schedule) is `{ id: null, name: <marker> }`. Same shape as `RevisionAuthor`. */
export interface WorkflowActor {
  id: string | null;
  name: string | null;
}

/**
 * One locale of one document. `locale` must be a locale of the content model. When the status field is not
 * localized the document has one state for all locales: a provider accepts any model locale and answers with
 * `locale` set to the model's default locale, under which it also records history and schedules.
 */
export interface WorkflowTarget {
  collection: string;
  documentId: string;
  locale: string;
}

export interface WorkflowState {
  /** The document counts as published in this state. Exactly one state of a definition is live. */
  live: boolean;
  /** Ordinary writes are refused while the locale is in this state; only a transition leaves it. */
  locked: boolean;
}

export interface WorkflowTransition {
  /** The states the transition starts from; never empty. */
  from: readonly string[];
  to: string;
  /** The permission the pipeline running this transition requires of its caller. */
  permission: string;
  /** Whether the transition may be planned for a later time. */
  schedulable: boolean;
  /** Whether the caller gives a reason with the transition. */
  comment: "none" | "optional" | "required";
}

/** The expanded definition of one collection: no templates, no defaults left to fill in. */
export interface WorkflowDefinition {
  /** The `enum` field of the document that holds the state. Its options are exactly the states. */
  field: string;
  /** The state a new document, and a new translation, starts in. */
  initial: string;
  states: Readonly<Record<string, WorkflowState>>;
  /** In the order a user interface offers them. */
  transitions: Readonly<Record<string, WorkflowTransition>>;
}

/** Why a transition cannot run now. `code` is an open, provider-defined set; a reader shows an unknown code generically. */
export interface TransitionBlock {
  code: string;
  details?: Record<string, unknown>;
}

/** A transition planned for a time. */
export interface WorkflowSchedule extends WorkflowTarget {
  id: string;
  transition: string;
  at: number;
  /** Who planned it. */
  by: WorkflowActor;
  createdAt: number;
  /** `missed`: the schedule did not and will not run; `blocked` says why. */
  state: "pending" | "missed";
  /** `null` while pending. */
  blocked: TransitionBlock | null;
}

/** A transition the current state allows, with the verdict of its conditions. */
export interface TransitionOption {
  transition: string;
  to: string;
  /** `null` when the conditions allow the transition now for this actor. Permissions are not part of this verdict. */
  blocked: TransitionBlock | null;
}

export interface WorkflowStatus extends WorkflowTarget {
  /** Read from the document's field on every call, never from the history; `null` when the locale is one of the model's but has no value yet (no translation). */
  state: string | null;
  /** Every transition whose `from` contains `state`, in definition order. */
  options: TransitionOption[];
  /** The target's pending and missed schedules, earliest `at` first. */
  schedules: WorkflowSchedule[];
}

/** A record of one transition that happened. It is never read back to decide the state. */
export interface HistoryEntry extends WorkflowTarget {
  id: string;
  transition: string;
  from: string;
  to: string;
  actor: WorkflowActor;
  /** Set when a schedule ran the transition: who planned it. */
  scheduledBy: WorkflowActor | null;
  comment: string | null;
  at: number;
}

export type WorkflowError = KestrelError<"NOT_FOUND" | "CONFLICT" | "VALIDATION" | "TRANSIENT">;

/**
 * A state machine per collection over a status field of the documents. The state is that field and nothing else;
 * the history records what happened. Running a transition and running due schedules are steps
 * (`WORKFLOW_STEPS` in `workflow.steps.ts`), not methods: this interface is what other code reads and plans.
 */
export interface Workflow {
  /** Every collection the provider runs a workflow for, expanded. Fixed at setup. */
  definitions(): Readonly<Record<string, WorkflowDefinition>>;
  /**
   * The state and the options for `actor`. `Ok(null)`: a collection without a definition, a document that does not
   * exist, or a locale outside the content model. A model locale the document has no translation in is a status
   * with `state: null` and no options. A non-default locale on a non-localized status field answers the document's
   * one state with `locale` set to the default locale.
   */
  status(target: WorkflowTarget, actor: WorkflowActor): Promise<Result<WorkflowStatus | null, WorkflowError>>;
  /** Newest first. A target without any transition yet, including a document that does not exist, is an empty page. */
  history(target: WorkflowTarget, options?: { limit?: number; offset?: number }): Promise<Result<Page<HistoryEntry>, WorkflowError>>;
  /**
   * Plans a schedulable transition for `at`, replacing a pending or missed schedule of the same transition and
   * target. `NOT_FOUND`: no such document or locale. `VALIDATION`: `at` is not in the future, or the transition is
   * unknown or not schedulable. `CONFLICT` (`details.reason: "state"`): neither the current state nor the `to` of an
   * earlier pending schedule of the target is in the transition's `from`.
   */
  schedule(target: WorkflowTarget, transition: string, at: number, by: WorkflowActor): Promise<Result<WorkflowSchedule, WorkflowError>>;
  /** `false` when there was nothing to remove. Removes a missed schedule too. */
  unschedule(target: WorkflowTarget, transition: string): Promise<Result<boolean, WorkflowError>>;
}

export const WORKFLOW = defineContract<Workflow>()("workflow@1", ["definitions", "status", "history", "schedule", "unschedule"]);
