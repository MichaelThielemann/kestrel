import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "insightsLoad",
  steps: ["authn.requireUser", "authz.requireRole", "authz.require:insights.read", "insights.readLoad"],
});
