import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "listNews",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:news.read",
    "content.list:news",
  ],
});
