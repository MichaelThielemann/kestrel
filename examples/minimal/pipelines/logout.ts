import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "logout",
  steps: ["authn.requireUser", "presence.leaveAll", "authn.logout", "events.emit:auth.loggedOut", "events.relay"],
});
