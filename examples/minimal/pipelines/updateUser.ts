import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "updateUser",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:users.manage",
    "authn.requireRecentAuth:300",
    "authz.validateRoles:roles",
    { atomic: ["authn.updateUser"] },
    "events.emit:user.updated",
    "events.relay",
  ],
});
