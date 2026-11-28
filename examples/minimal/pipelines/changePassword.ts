import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "changePassword",
  steps: ["authn.requireUser", "authz.requireRole", "ratelimit.check:passwordCheck", "authn.changePassword"],
});
