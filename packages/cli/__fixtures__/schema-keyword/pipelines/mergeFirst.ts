import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";

export default definePipeline({ name: "mergeFirst", steps: ["combine.merge"] });
