import { StoreError, type ObjectStore } from "./store.ts";

/** A call a {@link deniedStore} may refuse, with the keys it names: the prefix of a listing, the source and the target of a copy. */
export interface DeniedCall {
  call: "list" | "head" | "get" | "read" | "put" | "copy";
  key: string;
  target?: string;
}

/** Wraps `store` so that it refuses each call `denies` picks: like a bucket that denies access to the key, or with the error `name` of another failure. */
export function deniedStore(
  store: ObjectStore,
  denies: (call: DeniedCall) => boolean,
  name = "AccessDenied",
): ObjectStore {
  const check = (call: DeniedCall): void => {
    if (denies(call)) throw new StoreError(`${call.call} "${call.key}"`, { name });
  };
  return {
    ...store,
    list: async (key) => {
      check({ call: "list", key });
      return store.list(key);
    },
    head: async (key) => {
      check({ call: "head", key });
      return store.head(key);
    },
    get: async (key) => {
      check({ call: "get", key });
      return store.get(key);
    },
    read: async (key, options) => {
      check({ call: "read", key });
      return store.read(key, options);
    },
    put: async (key, data, options) => {
      check({ call: "put", key });
      return store.put(key, data, options);
    },
    copy: async (key, target, options) => {
      check({ call: "copy", key, target });
      return store.copy(key, target, options);
    },
  };
}
