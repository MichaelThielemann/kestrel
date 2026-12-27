import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "purgeExpiredMedia",
  steps: ["media.selectExpiredTrash", "media.purge", "references.recheck:media", "images.removeMany", "events.emit:media.deleted"],
});
