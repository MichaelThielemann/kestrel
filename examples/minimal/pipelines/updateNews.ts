import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "updateNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.write",
    {
      atomic: [
        "workflow.guard:news",
        "content.complete:news?status=published&initial=draft",
        "content.update:news",
        "revisions.record:news",
      ],
    },
    "events.emit:news.updated",
    "events.relay",
  ],
});
