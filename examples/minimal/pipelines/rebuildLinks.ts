import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "rebuildLinks",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:system.manage", "links.rebuild"],
});
