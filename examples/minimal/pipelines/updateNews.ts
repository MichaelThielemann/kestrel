import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "updateNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.write",
    { atomic: ["workflow.guard:news", "content.update:news", "revisions.record:news"] },
    "events.emit:news.updated",
    "events.relay",
  ],
});
