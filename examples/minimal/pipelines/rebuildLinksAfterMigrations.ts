import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "rebuildLinksAfterMigrations",
  steps: ["links.rebuild"],
});
