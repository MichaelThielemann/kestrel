import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "serveSearchIndex",
  steps: ["delivery.readSearchIndex", "authz.fields:indexFile?shape=file"],
});
