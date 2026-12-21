import { definePipeline } from "../modules.ts";

export default definePipeline({
  name: "removeUserInbox",
  steps: ["inbox.removeUser"],
});
