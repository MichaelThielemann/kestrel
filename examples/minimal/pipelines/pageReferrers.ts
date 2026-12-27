import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "pageReferrers",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:pages.manage",
    "references.referrers:pages?deletedBy=deletePage",
    "site.refusals:pages?deletedBy=deletePage",
    "content.translationRefusals:pages?deletedBy=deletePageTranslation",
    "site.translationRefusals:pages?deletedBy=deletePageTranslation",
  ],
});
