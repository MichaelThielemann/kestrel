import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "createNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.write",
    {
      atomic: [
        "workflow.guard:news",
        "content.complete:news?status=published&initial=draft&origin=new",
        "content.create:news",
        "revisions.record:news",
      ],
    },
    "events.emit:news.created",
    "events.relay",
  ],
});
