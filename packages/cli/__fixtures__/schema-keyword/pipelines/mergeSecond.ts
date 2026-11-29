import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";

export default definePipeline({ name: "mergeSecond", steps: ["combine.merge"] });
