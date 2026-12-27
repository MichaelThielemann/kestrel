import { DEFAULT_MAX_BODY_BYTES, jsonBodyLimit } from "./bodyRead.ts";

const PARALLEL_UPLOADS = 8;
const PARALLEL_JSON_BODIES = 4;

/**
 * The part of a `BodyBudget` in which bytes count: `files` for a `multipart/form-data` body, `json` for a JSON body
 * and for the fields of a multipart body. Neither part gives room to the other.
 */
export type BodyPot = "files" | "json";

const REFUSAL_TEXT: Readonly<Record<BodyPot, string>> = {
  files: "request body not accepted: the uploads of other requests use up the memory set aside for uploads",
  json: "request body not accepted: the JSON bodies and form fields of other requests use up the memory set aside for them",
};

/** The `details` of the answer to a body that does not fit into `pot`. */
export function bodyBudgetDetails(pot: BodyPot): { reason: "body-budget"; pot: BodyPot; retryAfterSeconds: number } {
  return { reason: "body-budget", pot, retryAfterSeconds: 5 };
}

/** The limits a `BodyBudget` is made from. */
export interface BodyBudgetOptions {
  /** The limit for one `multipart/form-data` body; 10 MiB when unset. */
  maxBodyBytes?: number | undefined;
  /** The limit for one JSON body; 1 MiB when unset, never above `maxBodyBytes`. The `json` part has room for four of them. */
  maxJsonBodyBytes?: number | undefined;
  /** The most bytes of request bodies held at the same time, both parts together; the `files` part is what the `json` part leaves. When unset, the `files` part has room for eight bodies of `maxBodyBytes`. */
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
  /** Counts `bytes` of this body in the `json` part from now on, for the fields of a multipart body, and gives back as many as the lease has taken of them; refuses them as `take` does. */
  moveToJson(bytes: number): void;
  /** Gives back everything taken; a second call does nothing. */
  release(): void;
}

/** Counts the bytes of all request bodies a server holds at the same time and refuses what goes over the limit of its part. */
export interface BodyBudget {
  /** The bytes held at the moment, over all requests and both parts. */
  readonly bufferedBytes: number;
  /** The lease of one request, whose bytes count in `pot`. */
  open(pot: BodyPot): BodyLease;
}

/** The state of a `BodyBudget` as the log line of a refused request records it. */
export interface BodyBudgetUse {
  /** The part the body did not fit into; the other two numbers are those of this part. */
  pot: BodyPot;
  /** The bytes held when the request was refused, its own included. */
  bufferedBytes: number;
  /** The limit those bytes count against. */
  bufferLimitBytes: number;
  hint: string;
}

/** The error for a request body that does not fit into the `BodyBudget`; `bodyRefusal` answers it with 503. */
export class BodyBudgetExceeded extends Error {
  readonly use: BodyBudgetUse;

  constructor(use: BodyBudgetUse) {
    super(REFUSAL_TEXT[use.pot]);
    this.use = use;
  }
}

function jsonPotBytes({ maxBodyBytes, maxJsonBodyBytes }: Omit<BodyBudgetOptions, "setting">): number {
  return PARALLEL_JSON_BODIES * jsonBodyLimit(maxBodyBytes, maxJsonBodyBytes);
}

/** Why `maxBufferedBodyBytes` is refused beside the other two limits, `undefined` when it is unset or large enough. */
export function bodyBudgetProblem(options: Omit<BodyBudgetOptions, "setting">): string | undefined {
  const { maxBodyBytes = DEFAULT_MAX_BODY_BYTES, maxBufferedBodyBytes } = options;
  const smallest = maxBodyBytes + jsonPotBytes(options);
  if (maxBufferedBodyBytes === undefined || maxBufferedBodyBytes >= smallest) return undefined;
  return `must be at least ${smallest} (maxBodyBytes plus ${PARALLEL_JSON_BODIES} times maxJsonBodyBytes), got ${maxBufferedBodyBytes}`;
}

/**
 * Creates the counter for the request bodies one server holds at the same time, in two parts that give each other no
 * room: `json` holds four bodies of the JSON body limit, `files` what `maxBufferedBodyBytes` leaves beside it, eight
 * bodies of `maxBodyBytes` by default. The parts are separate because parsed JSON takes many times the memory of its
 * bytes. Throws when `maxBufferedBodyBytes` has no room for the `json` part and one body of `maxBodyBytes`.
 */
export function createBodyBudget(options: BodyBudgetOptions): BodyBudget {
  const { maxBodyBytes = DEFAULT_MAX_BODY_BYTES, maxBufferedBodyBytes, setting } = options;
  const problem = bodyBudgetProblem(options);
  if (problem !== undefined) throw new Error(`${setting}: ${problem}`);
  const json = jsonPotBytes(options);
  const limits: Readonly<Record<BodyPot, number>> = {
    json,
    files: maxBufferedBodyBytes === undefined ? PARALLEL_UPLOADS * maxBodyBytes : maxBufferedBodyBytes - json,
  };
  const hints: Readonly<Record<BodyPot, string>> = {
    files: `raise ${setting} if the server has the memory for it`,
    json: `the limit is ${PARALLEL_JSON_BODIES} times maxJsonBodyBytes; raise maxJsonBodyBytes if the server has the memory for it`,
  };
  const held: Record<BodyPot, number> = { files: 0, json: 0 };
  return {
    get bufferedBytes() {
      return held.files + held.json;
    },
    open(pot) {
      const own: Record<BodyPot, number> = { files: 0, json: 0 };
      let released = false;
      const count = (part: BodyPot, bytes: number): void => {
        own[part] += bytes;
        held[part] += bytes;
      };
      const release = (): void => {
        released = true;
        count("files", -own.files);
        count("json", -own.json);
      };
      const check = (part: BodyPot, bytes: number): void => {
        if (held[part] + bytes > limits[part])
          throw new BodyBudgetExceeded({
            pot: part,
            bufferedBytes: held[part],
            bufferLimitBytes: limits[part],
            hint: hints[part],
          });
      };
      const take = (part: BodyPot, bytes: number): void => {
        if (released) throw new Error("the request of this body has ended");
        try {
          check(part, bytes);
        } catch (error) {
          release();
          throw error;
        }
        count(part, bytes);
      };
      return {
        check: (bytes) => check(pot, bytes),
        take: (bytes) => take(pot, bytes),
        moveToJson: (bytes) => {
          if (pot === "json") return;
          take("json", bytes);
          count(pot, -Math.min(bytes, own.files));
        },
        release,
      };
    },
  };
}
