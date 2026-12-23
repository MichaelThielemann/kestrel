import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "deliveryOverview",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:pages.manage", "delivery.readStaleStatus"],
});
