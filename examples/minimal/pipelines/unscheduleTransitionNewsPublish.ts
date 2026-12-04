import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "unscheduleTransitionNewsPublish",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.publish",
    "workflow.unschedule:news?transition=publish",
  ],
});
