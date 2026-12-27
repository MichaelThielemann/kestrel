import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "createUser",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:users.manage",
    "authn.requireRecentAuth:300",
    "authz.validateRoles:roles",
    "authn.createUser",
    "events.emit:user.created",
    "events.relay",
  ],
});
