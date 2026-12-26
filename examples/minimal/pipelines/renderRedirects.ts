import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "renderRedirects",
  steps: ["delivery.deliveredPaths", "redirects.render", "authz.fields:redirectRules?shape=array"],
});
