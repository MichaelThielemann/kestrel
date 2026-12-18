import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "leavePagePresence",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:pages.write", "presence.leave:pages"],
});
