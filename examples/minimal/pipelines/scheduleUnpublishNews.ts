import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "scheduleUnpublishNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.publish",
    "workflow.schedule:news?transition=unpublish",
  ],
});
