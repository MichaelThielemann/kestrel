import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "runScheduledNewsTransition",
  steps: [
    { atomic: ["workflow.applyScheduled:news", "revisions.record:news?author=schedule"] },
    "events.emit:news.updated",
  ],
});
