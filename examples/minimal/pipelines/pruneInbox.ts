import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "pruneInbox",
  steps: ["inbox.prune"],
});
