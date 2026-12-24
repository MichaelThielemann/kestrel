import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "refreshRedirects",
  steps: ["redirects.skipCurrent", "redirects.export"],
});
