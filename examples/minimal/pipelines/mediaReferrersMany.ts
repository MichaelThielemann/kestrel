import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "mediaReferrersMany",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:pages.manage",
    "references.referrersMany:media?deletedBy=deleteMedia",
  ],
});
