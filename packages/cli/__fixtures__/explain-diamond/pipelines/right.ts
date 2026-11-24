import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";

export default definePipeline({ name: "right", steps: ["things.note", "events.emit:finish"] });
