import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "schedulePublishNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.publish",
    "workflow.schedule:news?transition=publish",
  ],
});
