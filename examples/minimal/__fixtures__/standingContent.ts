import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import type { ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";

export interface StandingWalk {
  /** The content type whose walk stands still. */
  type: string;
  /** Whether the walk stands still before it reads its first page or once it has read it. */
  moment: "before" | "after";
  opened: Promise<void>;
  reached?: () => void;
}

/** `module` with a content whose first walk over `type`, a list in the order of the ids, stands still until `opened`. */
export function withStandingWalk(module: ModuleDefinition, { type: walked, moment, opened, reached }: StandingWalk): ModuleDefinition {
  let isStanding = false;
  const stand = (): Promise<void> => {
    reached?.();
    return opened;
  };
  return {
    ...module,
    setup(config, deps) {
      const content = deps.get(CONTENT);
      const list: Content["list"] = async (type, filter, options) => {
        const isWalk = !isStanding && type === walked && options?.sort?.id === "asc";
        if (isWalk) isStanding = true;
        if (isWalk && moment === "before") await stand();
        const page = await content.list(type, filter, options);
        if (isWalk && moment === "after") await stand();
        return page;
      };
      return module.setup(config, { ...deps, get: <T>(contract: Contract<T>): T => (contract.name === CONTENT.name ? boundaryCast<T>({ ...content, list }, "host") : deps.get(contract)) });
    },
  };
}
