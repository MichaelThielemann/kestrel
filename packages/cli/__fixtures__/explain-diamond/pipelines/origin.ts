import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";

export default definePipeline({ name: "origin", steps: ["things.note", "events.emit:fan.out"] });
