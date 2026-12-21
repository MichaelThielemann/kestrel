import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "removeInboxMessages",
  steps: ["authn.requireUser", "authz.requireRole", "inbox.remove"],
});
