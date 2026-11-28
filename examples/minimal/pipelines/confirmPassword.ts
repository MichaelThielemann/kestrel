import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "confirmPassword",
  steps: ["authn.requireUser", "authz.requireRole", "ratelimit.check:passwordCheck", "authn.confirmPassword"],
});
