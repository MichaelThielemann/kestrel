import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "deleteNewsTranslation",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.write",
    { atomic: ["workflow.guard:news?write=removeTranslation", "content.removeTranslation:news", "revisions.removeTranslation:news", "workflow.remove:news"] },
    "events.emit:news.translationRemoved",
    "events.relay",
  ],
});
