import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "deleteMedia",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:media.delete",
    "references.guard:media",
    "media.remove",
    "images.remove",
    "references.recheck:media",
    "events.emit:media.deleted",
    "events.relay",
  ],
});
