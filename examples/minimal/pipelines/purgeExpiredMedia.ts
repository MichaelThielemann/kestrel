import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "purgeExpiredMedia",
  steps: [
    "media.selectExpiredTrash",
    "media.purge",
    "images.removeMany",
    "references.recheck:media",
    "events.emit:media.deleted",
  ],
});
