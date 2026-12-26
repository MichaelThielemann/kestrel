import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "refreshRedirects",
  steps: ["delivery.deliveredPaths", "redirects.skipCurrent", "redirects.export"],
});
