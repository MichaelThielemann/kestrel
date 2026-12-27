import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "stripStoredMedia",
  steps: [
    "authn.requireUser",
    "authz.requireRole",
    "authz.require:media.manage",
    "media.stripStored",
    "events.emit:media.updated",
    "events.relay",
  ],
});
