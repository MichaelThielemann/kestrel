import { KEPT_REASONS } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";

/** The values `details.reason` takes in a failure of workflow/default, with the situation each one stands for. */
export const WORKFLOW_REASONS = {
  blocked: "a condition of the transition refuses it; details.code names the condition",
  comment: "the transition needs a comment",
  "comment-not-taken": "a comment was sent, and the transition takes none; details.transition names it",
  stale: "the document was changed since it was read",
  state: "the transition does not start from the state of the document",
  live: "the translation to remove is live",
  locked: "the document is in a state only a transition leaves",
  "transition-required": "a write would change the state, which only a transition does",
  "no-workflow": "the collection has no workflow",
  "unknown-locale": "the locale is none of the content model",
  "kept-field": KEPT_REASONS["kept-field"],
  "kept-required": KEPT_REASONS["kept-required"],
  unknown: "the failure names no reason of this list",
} as const;

export type WorkflowReason = keyof typeof WORKFLOW_REASONS;
