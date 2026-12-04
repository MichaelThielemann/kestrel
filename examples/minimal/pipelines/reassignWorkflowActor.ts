import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "reassignWorkflowActor",
  steps: [
    "authn.verifyUser:result.reassignTo",
    "workflow.reassignActor",
  ],
});
