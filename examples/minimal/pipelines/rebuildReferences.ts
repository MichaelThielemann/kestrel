import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "rebuildReferences",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:system.manage", "references.rebuild"],
});
