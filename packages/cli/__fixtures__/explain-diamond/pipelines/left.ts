import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";

export default definePipeline({ name: "left", steps: ["things.note", "events.emit:merge"] });
