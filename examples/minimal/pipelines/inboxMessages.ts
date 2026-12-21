import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "inboxMessages",
  steps: ["authn.requireUser", "authz.requireRole", "inbox.list"],
});
