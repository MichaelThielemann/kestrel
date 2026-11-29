import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "listAudit",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:audit.read", "audit.list"],
});
