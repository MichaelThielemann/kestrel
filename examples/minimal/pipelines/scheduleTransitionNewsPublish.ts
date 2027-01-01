import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "scheduleTransitionNewsPublish",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.publish",
    { atomic: ["workflow.schedule:news?transition=publish"] },
  ],
});
