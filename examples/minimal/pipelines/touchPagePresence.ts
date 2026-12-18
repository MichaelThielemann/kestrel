import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "touchPagePresence",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:pages.write", "presence.touch:pages"],
});
