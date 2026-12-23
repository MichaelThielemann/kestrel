import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "pagesDeliveryStatus",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:pages.manage", "delivery.readTypeStatus:pages"],
});
