export class BodyTooLarge extends Error {}

/** The limit for a body that is not `multipart/form-data` when none is configured: 1 MiB. */
export const DEFAULT_MAX_JSON_BODY_BYTES = 1024 * 1024;

/** How long a body that is not `multipart/form-data` may take to arrive in the h3 adapter when none is configured: 30 s. */
export const DEFAULT_JSON_BODY_READ_TIMEOUT_MS = 30_000;

/** The error of `readRequestBody` for a body that did not arrive within its `timeoutMs`. */
export class BodyReadTimeout extends Error {}

async function* withinTimeout(stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, timeoutMs: number): AsyncGenerator<Uint8Array> {
  const iterator = Symbol.asyncIterator in stream ? stream[Symbol.asyncIterator]() : stream[Symbol.iterator]();
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new BodyReadTimeout(`body not received within ${timeoutMs} ms`));
    }, timeoutMs);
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

/**
 * Reads a request body into one buffer, throwing `BodyTooLarge` before the first chunk when the declared
 * `Content-Length` exceeds `maxBytes`, and otherwise as soon as the bytes read do; no chunk is pulled after that.
 * With `timeoutMs`, a body that has not arrived in full that many milliseconds after the call is refused with the
 * error `bodyRefusal` answers as a request timeout (408).
 */
export async function readRequestBody(stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, maxBytes: number, contentLength?: string, timeoutMs?: number): Promise<Buffer> {
  const declared = contentLength === undefined || !/^\d+$/.test(contentLength.trim()) ? undefined : Number(contentLength.trim());
  if (declared !== undefined && declared > maxBytes) throw new BodyTooLarge(`body exceeds ${maxBytes} bytes`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of timeoutMs === undefined ? stream : withinTimeout(stream, timeoutMs)) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new BodyTooLarge(`body exceeds ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
