import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "markInboxRead",
  steps: ["authn.requireUser", "authz.requireRole", "inbox.markRead"],
});
