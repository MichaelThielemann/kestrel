import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "transitionNewsUnpublish",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.publish",
    { atomic: ["workflow.apply:news?transition=unpublish", "revisions.record:news"] },
    "events.emit:news.updated",
    "events.relay",
  ],
});
