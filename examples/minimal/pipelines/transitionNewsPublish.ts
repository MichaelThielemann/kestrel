import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "transitionNewsPublish",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.publish",
    { atomic: ["workflow.apply:news?transition=publish", "revisions.record:news"] },
    "events.emit:news.updated",
    "events.relay",
  ],
});
