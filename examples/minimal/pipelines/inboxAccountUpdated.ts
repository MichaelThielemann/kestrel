import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "inboxAccountUpdated",
  steps: ["inbox.deliver:account.updated?to=id&unlessActor=true"],
});
