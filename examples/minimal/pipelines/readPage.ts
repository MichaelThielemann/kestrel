import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "readPage",
  steps: [
    "authn.identifyUser",
    "authz.require:pages.read",
    "content.get:pages?status=published",
    "site.omitHiddenBlocks:pages?field=body",
    "content.dropUndeclared:pages",
    "site.attachPaths:pages?reachable",
    "authz.fields:pages?shape=item",
  ],
});
