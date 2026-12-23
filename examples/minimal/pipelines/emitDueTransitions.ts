import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "emitDueTransitions",
  steps: [
    "workflow.emitDue",
    "workflow.emitMissed",
  ],
});
