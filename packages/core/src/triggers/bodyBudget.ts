import { DEFAULT_MAX_BODY_BYTES, jsonBodyLimit } from "./bodyRead.ts";

const PARALLEL_BODIES = 8;

/** The `details` of the answer to a body that does not fit. */
export const BODY_BUDGET_DETAILS = { reason: "body-budget", retryAfterSeconds: 5 } as const;

/** The limits a `BodyBudget` is made from. */
export interface BodyBudgetOptions {
  /** The limit for one `multipart/form-data` body; 10 MiB when unset. */
  maxBodyBytes?: number | undefined;
  /** The limit for one body of any other type; 1 MiB when unset, never above `maxBodyBytes`. */
  maxJsonBodyBytes?: number | undefined;
  /** The most bytes of request bodies held at the same time; when unset, room for eight bodies of the largest size of each kind. */
  maxBufferedBodyBytes?: number | undefined;
  /** The name under which the server's operator sets `maxBufferedBodyBytes`; errors and log lines use it. */
  setting: string;
}

/** What the bytes of one request body take from a `BodyBudget`. */
export interface BodyLease {
  /** Throws `BodyBudgetExceeded` when `bytes` more would not fit; takes nothing. */
  check(bytes: number): void;
  /** Counts `bytes` that arrived. When they do not fit, releases the lease and throws `BodyBudgetExceeded`. Throws once the lease is released. */
  take(bytes: number): void;
  /** Gives back everything taken; a second call does nothing. */
  release(): void;
}

/** Counts the bytes of all request bodies a server holds at the same time and refuses what goes over the limit. */
export interface BodyBudget {
  /** The bytes held at the moment, over all requests. */
  readonly bufferedBytes: number;
  /** The lease of one request; `multipart` bodies cannot use the part that is reserved for the others. */
  open(multipart: boolean): BodyLease;
}

/** The state of a `BodyBudget` as the log line of a refused request records it. */
export interface BodyBudgetUse {
  /** The bytes held when the request was refused, its own included; for a `multipart/form-data` body those of all such bodies. */
  bufferedBytes: number;
  /** The limit those bytes count against; for a `multipart/form-data` body without the part reserved for the others. */
  bufferLimitBytes: number;
  hint: string;
}

/** The error for a request body that does not fit into the `BodyBudget`; `bodyRefusal` answers it with 503. */
export class BodyBudgetExceeded extends Error {
  readonly use: BodyBudgetUse;

  constructor(use: BodyBudgetUse) {
    super("request body not accepted: the bodies of other requests use up the memory set aside for them");
    this.use = use;
  }
}

function reservedBytes({ maxBodyBytes, maxJsonBodyBytes }: Omit<BodyBudgetOptions, "setting">): number {
  return PARALLEL_BODIES * jsonBodyLimit(maxBodyBytes, maxJsonBodyBytes);
}

/** Why `maxBufferedBodyBytes` is refused beside the other two limits, `undefined` when it is unset or large enough. */
export function bodyBudgetProblem(options: Omit<BodyBudgetOptions, "setting">): string | undefined {
  const { maxBodyBytes = DEFAULT_MAX_BODY_BYTES, maxBufferedBodyBytes } = options;
  const smallest = maxBodyBytes + reservedBytes(options);
  if (maxBufferedBodyBytes === undefined || maxBufferedBodyBytes >= smallest) return undefined;
  return `must be at least ${smallest} (maxBodyBytes plus ${PARALLEL_BODIES} times maxJsonBodyBytes), got ${maxBufferedBodyBytes}`;
}

/**
 * Creates the counter for the request bodies one server holds at the same time. The default limit has room for eight
 * bodies of `maxBodyBytes` and eight of the JSON body limit; the second part is reserved for bodies that are not
 * `multipart/form-data`. Throws when `maxBufferedBodyBytes` has no room for the reserve and one body of `maxBodyBytes`.
 */
export function createBodyBudget(options: BodyBudgetOptions): BodyBudget {
  const { maxBodyBytes = DEFAULT_MAX_BODY_BYTES, setting } = options;
  const problem = bodyBudgetProblem(options);
  if (problem !== undefined) throw new Error(`${setting}: ${problem}`);
  const reserved = reservedBytes(options);
  const limit = options.maxBufferedBodyBytes ?? PARALLEL_BODIES * maxBodyBytes + reserved;
  const hint = `raise ${setting} if the server has the memory for it`;
  let held = 0;
  let heldMultipart = 0;
  return {
    get bufferedBytes() {
      return held;
    },
    open(multipart) {
      let own = 0;
      let released = false;
      const count = (bytes: number): void => {
        own += bytes;
        held += bytes;
        if (multipart) heldMultipart += bytes;
      };
      const release = (): void => {
        released = true;
        count(-own);
      };
      const check = (bytes: number): void => {
        if (multipart && heldMultipart + bytes > limit - reserved) throw new BodyBudgetExceeded({ bufferedBytes: heldMultipart, bufferLimitBytes: limit - reserved, hint });
        if (held + bytes > limit) throw new BodyBudgetExceeded({ bufferedBytes: held, bufferLimitBytes: limit, hint });
      };
      return {
        check,
        take(bytes) {
          if (released) throw new Error("the request of this body has ended");
          try {
            check(bytes);
          } catch (error) {
            release();
            throw error;
          }
          count(bytes);
        },
        release,
      };
    },
  };
}
