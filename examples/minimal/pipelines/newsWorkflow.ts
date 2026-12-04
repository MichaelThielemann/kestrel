import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "newsWorkflow",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.manage",
    "workflow.status:news",
  ],
});
