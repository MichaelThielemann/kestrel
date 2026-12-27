import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";

/** The stable codes of the failures a variant records in `error`, with the situation each one stands for. `unknown` stands for a row stored before its code was recorded. */
export const IMAGE_FAILURE_CODES = {
  undecodable:
    "the original cannot be decoded: its header is unreadable or it exceeds limitInputPixels; retrying does not help",
  "render-timeout": "a render did not finish within renderTimeoutMs",
  "content-mismatch": "the bytes of the original do not match its media type",
  "render-crashed":
    "the render process ended during the render: it crashed or was killed from outside, on Linux often by the kernel for lack of memory",
  "render-over-memory": "the render needed more memory than isolation.memoryLimitMb allows",
  "render-failed": "the renderer raised an error while decoding, resizing or encoding the original",
  "empty-render": "the renderer finished without producing any bytes",
  "storage-write-failed": "the render could not be written to the blobstore or to its public copy",
  "attempts-exhausted": "a render was begun maxAttempts times without finishing, so no further attempt is made",
  unknown: "the variant failed before its code was recorded",
} as const;

export type ImageFailureCode = keyof typeof IMAGE_FAILURE_CODES;

function isFailureCode(value: string): value is ImageFailureCode {
  return Object.hasOwn(IMAGE_FAILURE_CODES, value);
}

/** The code of a stored row: `unknown` when the row has none or one this version does not know. */
export function failureCodeOf(stored: string | null | undefined): ImageFailureCode {
  return typeof stored === "string" && isFailureCode(stored) ? stored : "unknown";
}

/** The codes of a render whose process ended before it answered. */
export type LostProcessCode = "render-crashed" | "render-over-memory";

export function isLostProcess(code: ImageFailureCode | null): code is LostProcessCode {
  return code === "render-crashed" || code === "render-over-memory";
}

/** The process of a render ended before it answered. */
export class RenderCrashed extends Error {
  readonly code: LostProcessCode;

  constructor(message: string, code: LostProcessCode = "render-crashed") {
    super(message);
    this.code = code;
  }
}

type RenderCode = "render-timeout" | LostProcessCode | "content-mismatch" | "render-failed" | "empty-render";

export function renderFailure(
  code: RenderCode,
  kind: "VALIDATION" | "TRANSIENT",
  message: string,
  cause?: unknown,
): KestrelError {
  return failure(kind, message, { details: { imageFailureCode: code }, ...(cause === undefined ? {} : { cause }) });
}

export function renderFailureCodeOf(error: KestrelError): ImageFailureCode {
  const code = error.details?.imageFailureCode;
  return typeof code === "string" ? failureCodeOf(code) : "render-failed";
}
