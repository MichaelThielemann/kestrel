import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "listPages",
  steps: [
    "authn.identifyUser",
    "authz.require:pages.read",
    "content.list:pages?status=published",
    "site.omitHiddenBlocks:pages?field=body",
    "content.dropUndeclared:pages",
    "site.attachPaths:pages?reachable",
    "authz.fields:pages?shape=list",
  ],
});
