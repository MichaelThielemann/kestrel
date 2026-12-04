import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "deleteNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.delete",
    { atomic: ["content.remove:news", "revisions.remove:news", "workflow.remove:news"] },
    "events.emit:news.deleted",
    "events.relay",
  ],
});
