import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "inboxUnread",
  steps: ["authn.requireUser", "authz.requireRole", "inbox.unread"],
});
