import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "newsWorkflowHistory",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.read",
    "workflow.history:news",
  ],
});
