import { constants } from "node:os";

/** The number of an exhausted disk quota as Node reports it, negated: Node has no name for it, only the system has. */
export const QUOTA_ERRNO = -constants.errno.EDQUOT;

/** What a write over the disk quota throws: `writeFileSync` with bytes says `UNKNOWN`, every asynchronous call and most others name the number. */
export const QUOTA_CODES = { UNKNOWN: "UNKNOWN: unknown error", numbered: `Unknown system error ${QUOTA_ERRNO}: Unknown system error ${QUOTA_ERRNO}` } as const;

/** The error Node throws for a call that ran into the disk quota. */
export function quotaError(kind: keyof typeof QUOTA_CODES = "UNKNOWN", call = "write"): Error {
  const text = QUOTA_CODES[kind];
  return Object.assign(new Error(`${text}, ${call}`), { code: text.slice(0, text.indexOf(":")), errno: QUOTA_ERRNO, syscall: call.split(" ")[0] });
}

/** What `mkdir` throws over the disk quota: a call with `recursive` hides the cause and says that the folder does not exist. */
export function quotaMkdirError(path: string, options: unknown): Error {
  if (typeof options !== "object" || options === null || Reflect.get(options, "recursive") !== true) return quotaError("numbered", `mkdir '${path}'`);
  return Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${path}'`), { code: "ENOENT", errno: -constants.errno.ENOENT, syscall: "mkdir", path });
}
