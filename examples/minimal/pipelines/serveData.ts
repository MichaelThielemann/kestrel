import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "serveData",
  steps: ["delivery.readData", "authz.fields:indexFile?shape=file"],
});
