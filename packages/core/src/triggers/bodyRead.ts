import { isUtf8 } from "node:buffer";
import type { BodyLease } from "./bodyBudget.ts";

export class BodyTooLarge extends Error {}

/** A body that arrived but does not parse; the message says why and answers the caller. */
export class InvalidBody extends Error {}

/**
 * The text of `bytes` in the encoding of JSON; bytes in another encoding are refused as `what`. Decoding would put U+FFFD
 * in the place of each and store that, and nobody would know what was sent.
 */
export function utf8Text(bytes: Uint8Array, what: string): string {
  const sent = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = sent.toString("utf8");
  if (isUtf8(sent)) return text;
  const decoded = Buffer.from(text, "utf8");
  const differs = sent.findIndex((byte, i) => byte !== decoded[i]);
  let at = differs < 0 ? sent.length : differs;
  while (((decoded[at] ?? 0) & 0xc0) === 0x80) at -= 1;
  throw new InvalidBody(`${what} is not UTF-8: no character begins at byte ${at}; send it encoded as UTF-8`);
}

/** A request body whose declared type is neither JSON nor multipart form data. */
export class UnsupportedMediaType extends Error {}

/** The limit for a body that is not `multipart/form-data` when none is configured: 1 MiB. */
export const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024;

/** The limit for any request body when `http.maxBodyBytes` is not configured: 10 MiB. */
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * The limit the HTTP trigger applies to a body that is not `multipart/form-data`: `maxJsonBodyBytes`, but never
 * more than `maxBodyBytes`. Both default to the configuration defaults when unset.
 */
export function jsonBodyLimit(
  maxBodyBytes: number = DEFAULT_MAX_BODY_BYTES,
  maxJsonBodyBytes: number = DEFAULT_MAX_JSON_BODY_BYTES,
): number {
  return Math.min(maxJsonBodyBytes, maxBodyBytes);
}

/** The error of `readRequestBody` for a body that did not arrive within its `timeoutMs`. */
export class BodyReadTimeout extends Error {}

const LONGEST_TIMER_MS = 2 ** 31 - 1;

async function* withinTimeout(
  stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  timeoutMs: number,
): AsyncGenerator<Uint8Array> {
  const iterator = Symbol.asyncIterator in stream ? stream[Symbol.asyncIterator]() : stream[Symbol.iterator]();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        timedOut = true;
        reject(new BodyReadTimeout(`body not received within ${timeoutMs} ms`));
      },
      Math.min(timeoutMs, LONGEST_TIMER_MS),
    );
  });
  expired.catch(() => undefined);
  try {
    for (;;) {
      const next = Promise.resolve(iterator.next());
      next.catch(() => undefined);
      const step = await Promise.race([next, expired]);
      if (step.done === true) return;
      yield step.value;
    }
  } finally {
    clearTimeout(timer);
    const closed = Promise.resolve(iterator.return?.());
    if (timedOut) closed.catch(() => undefined);
    else await closed;
  }
}

const SMALL_CHUNK_BYTES = 1024;
const MAX_BLOCK_BYTES = 64 * 1024;

interface CollectedChunks {
  add(chunk: Uint8Array): void;
  clear(): void;
  joined(): Buffer;
}

function collectChunks(): CollectedChunks {
  const parts: Uint8Array[] = [];
  let block = new Uint8Array(0);
  let filled = 0;
  let size = 0;
  const closeBlock = (): void => {
    if (filled > 0) parts.push(block.subarray(0, filled));
    block = block.subarray(filled);
    filled = 0;
  };
  return {
    add(chunk) {
      if (chunk.byteLength >= SMALL_CHUNK_BYTES) {
        closeBlock();
        parts.push(chunk);
      } else {
        if (filled + chunk.byteLength > block.byteLength) {
          closeBlock();
          block = new Uint8Array(Math.min(Math.max(size, SMALL_CHUNK_BYTES), MAX_BLOCK_BYTES));
        }
        block.set(chunk, filled);
        filled += chunk.byteLength;
      }
      size += chunk.byteLength;
    },
    clear() {
      parts.length = 0;
      block = new Uint8Array(0);
      filled = 0;
    },
    joined() {
      closeBlock();
      return Buffer.concat(parts);
    },
  };
}

/**
 * Reads a request body into one buffer, throwing `BodyTooLarge` before the first chunk when the declared
 * `Content-Length` exceeds `maxBytes`, and otherwise as soon as the bytes read do; no chunk is pulled after that.
 * With `timeoutMs`, a body that has not arrived in full that many milliseconds after the call is refused with the
 * error `bodyRefusal` answers as a request timeout (408). With `lease`, the declared length is checked against the
 * room left before the first chunk, and each chunk is taken from it as it arrives; the caller releases the lease. A
 * body that runs out of room on the way is read to its end without being kept, so that a client which writes the
 * whole body before it reads gets the answer; the refusal stands when the rest does not arrive.
 */
export async function readRequestBody(
  stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  maxBytes: number,
  contentLength?: string,
  timeoutMs?: number,
  lease?: BodyLease,
): Promise<Buffer> {
  const declared =
    contentLength === undefined || !/^\d+$/.test(contentLength.trim()) ? undefined : Number(contentLength.trim());
  if (declared !== undefined && declared > maxBytes) throw new BodyTooLarge(`body exceeds ${maxBytes} bytes`);
  if (declared !== undefined) lease?.check(declared);
  const chunks = collectChunks();
  let size = 0;
  let refusal: { error: unknown } | undefined;
  try {
    for await (const chunk of timeoutMs === undefined ? stream : withinTimeout(stream, timeoutMs)) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new BodyTooLarge(`body exceeds ${maxBytes} bytes`);
      if (refusal !== undefined) continue;
      try {
        lease?.take(chunk.byteLength);
        chunks.add(chunk);
      } catch (error) {
        refusal = { error };
        chunks.clear();
      }
    }
  } catch (error) {
    if (refusal === undefined || error instanceof BodyTooLarge) throw error;
  }
  if (refusal !== undefined) throw refusal.error;
  return chunks.joined();
}
