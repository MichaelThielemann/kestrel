import sharp from "sharp";
import { renderPixels, type Planned, type Rendered, type Renderer, type RenderOptions } from "./generate.ts";
import type { Size } from "./sizes.ts";

/** The default for `decodeOnceMaxBytes`: 160 MB over all running runs, one progressive or EXIF-turned picture of 26 megapixels, or two plain ones of 24. */
export const DEFAULT_DECODE_ONCE_MAX_BYTES = 160_000_000;

/** A decoded original: oriented, 8 bit, one to four channels per pixel. */
export interface Pixels {
  data: Uint8Array;
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
}

/** Decodes an original into pixels, turned as its EXIF orientation says and converted to sRGB. The caller owns them and frees a buffer they fill completely. */
export type Decoder = (original: Uint8Array, options: RenderOptions) => Promise<Pixels>;

/** How the caller follows one piece of work. */
export interface Watch {
  /** Aborted when the caller stops waiting for the work. */
  signal: AbortSignal;
  /** Called when the work begins; its time limit counts from then on, and work that never calls it has none. */
  started: () => void;
}

/** Renders the sizes of one original during one run. */
export interface RenderSession {
  /** Whether opening the session decoded the original. */
  readonly decoded: boolean;
  /** Whether the session can render no more, because the process that held it ended. */
  readonly lost?: boolean;
  render(size: Size, planned: Planned, watch: Watch): Promise<Rendered>;
  /** Frees what the session holds and gives back its share of the budget, at once or when the last running render has settled. */
  close(): void;
}

/** A request for a session. When its `signal` is aborted, the session gives back what it reserved once its decode has settled. */
export interface SessionRequest extends Omit<RenderOptions, "signal">, Watch {
  /** Whether the run has at least two different renders open, so that decoding the original once saves work. */
  decodeOnce: boolean;
}

export type SessionOpener = (original: Uint8Array, request: SessionRequest) => Promise<RenderSession>;

export const decodePixels: Decoder = async (original, options) => {
  const decoder = sharp(original, { failOn: "error", limitInputPixels: options.limitInputPixels });
  const limited = options.timeoutSeconds === undefined ? decoder : decoder.timeout({ seconds: options.timeoutSeconds });
  const { data, info } = await limited.rotate().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
};

async function decodeCost(
  original: Uint8Array,
  limitInputPixels: number | undefined,
): Promise<{ bytes: number; factor: number } | null> {
  const { width, height, channels, depth, space, isProgressive, orientation } = await sharp(original, {
    failOn: "error",
    limitInputPixels,
  }).metadata();
  if (
    depth !== "uchar" ||
    space === "cmyk" ||
    width === undefined ||
    height === undefined ||
    channels === undefined ||
    channels > 4
  )
    return null;
  const factor = isProgressive === true || (orientation ?? 1) > 1 ? 2 : 1;
  return { bytes: width * height * (channels < 3 ? channels + 2 : channels) * factor, factor };
}

function resizable(buffer: ArrayBufferLike): buffer is ArrayBuffer & { transfer(byteLength: number): ArrayBuffer } {
  return buffer instanceof ArrayBuffer && "transfer" in buffer;
}

function free({ data: { buffer, byteOffset, byteLength } }: Pixels): void {
  if (resizable(buffer) && byteOffset === 0 && byteLength === buffer.byteLength) buffer.transfer(0);
}

function createBudget(max: number): (bytes: number) => (() => void) | null {
  let taken = 0;
  return (bytes) => {
    if (taken + bytes > max) return null;
    taken += bytes;
    let held = true;
    return () => {
      if (held) taken -= bytes;
      held = false;
    };
  };
}

function decodedSession(decoded: Pixels, options: RenderOptions, release: () => void): RenderSession {
  let pixels: Pixels | null = decoded;
  let running = 0;
  let closed = false;
  const freeWhenUnread = (): void => {
    if (!closed || running > 0 || pixels === null) return;
    free(pixels);
    pixels = null;
    release();
  };
  return {
    decoded: true,
    render: async (size, planned, { signal, started }) => {
      if (closed || pixels === null) throw new Error("the render session is closed");
      running += 1;
      started();
      try {
        return await renderPixels(pixels, size, planned, { ...options, signal });
      } finally {
        running -= 1;
        freeWhenUnread();
      }
    },
    close: () => {
      closed = true;
      freeWhenUnread();
    },
  };
}

/** Opens render sessions that share one budget of `maxBytes` decoded pixels. A picture counts its decoded bytes, twice that when it is progressive or turned by its EXIF orientation, as it is then held a second time while it is decoded. A session outside the budget, or without a `decode`, renders every size from the original. */
export function createSessions(renderImage: Renderer, decode: Decoder | null, maxBytes: number): SessionOpener {
  const take = createBudget(maxBytes);
  return async (original, { decodeOnce, signal, started, ...options }) => {
    started();
    const fromOriginal: RenderSession = {
      decoded: false,
      render: (size, planned, watch) => {
        watch.started();
        return renderImage(original, size, planned, { ...options, signal: watch.signal });
      },
      close: () => {},
    };
    if (!decodeOnce || decode === null || maxBytes === 0) return fromOriginal;
    const cost = await decodeCost(original, options.limitInputPixels);
    if (cost === null || signal.aborted) return fromOriginal;
    let release = take(cost.bytes);
    if (release === null) return fromOriginal;
    let pixels: Pixels | null;
    try {
      pixels = await decode(original, options);
    } catch (cause) {
      release();
      throw cause;
    }
    if (signal.aborted) {
      free(pixels);
      release();
      return fromOriginal;
    }
    const needed = pixels.data.byteLength * cost.factor;
    if (needed > cost.bytes) {
      release();
      release = take(needed);
      if (release === null) {
        free(pixels);
        return fromOriginal;
      }
    }
    return decodedSession(pixels, options, release);
  };
}
