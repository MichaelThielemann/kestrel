import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "newsDependents",
  steps: ["delivery.markDependents:news"],
});
