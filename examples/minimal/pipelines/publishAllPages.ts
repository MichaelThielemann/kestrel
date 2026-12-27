import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "publishAllPages",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:pages.manage",
    "delivery.publishAll:pages",
    "delivery.deliveredPaths",
    "redirects.export",
    "delivery.requestIndexes",
  ],
});
