import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "pageReferrersMany",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:pages.manage",
    "references.referrersMany:pages?deletedBy=deletePage",
    "site.refusals:pages?deletedBy=deletePage",
  ],
});
