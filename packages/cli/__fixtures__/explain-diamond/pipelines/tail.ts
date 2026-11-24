import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";

export default definePipeline({ name: "tail", steps: ["things.note", "events.emit:fan.out"] });
