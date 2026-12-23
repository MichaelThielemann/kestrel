import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "inboxNewsMissed",
  steps: [
    "workflow.loadMissed:news",
    "authn.checkRecipient:userId?permission=news.manage",
    "inbox.deliver:workflow.missed?to=userId&params=collection,id,locale,transition,plannedAt,blocked.code,blocked.details.locale,blocked.details.total,blocked.details.latenessSeconds",
  ],
});
