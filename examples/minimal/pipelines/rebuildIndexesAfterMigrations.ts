import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "rebuildIndexesAfterMigrations",
  steps: ["references.rebuild", "references.scan", "links.rebuild"],
});
