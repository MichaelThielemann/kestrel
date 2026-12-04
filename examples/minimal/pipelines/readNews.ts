import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "readNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.read",
    "content.get:news",
  ],
});
