import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "retryReassignWorkflowActor",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:users.manage",
    "authn.requireAbsentUser",
    "authn.verifyUser:reassignTo",
    "workflow.reassignActor",
  ],
});
