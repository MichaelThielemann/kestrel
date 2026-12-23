import sharp from "sharp";
import { renderPixels, type Planned, type Rendered, type Renderer, type RenderOptions } from "./generate.ts";
import type { Size } from "./sizes.ts";

/** The default for `decodeOnceMaxBytes`: 80 MB of decoded pixels over all running runs, one picture of 26 megapixels, or 20 with transparency. */
export const DEFAULT_DECODE_ONCE_MAX_BYTES = 80_000_000;

/** A decoded original: oriented, 8 bit, one to four channels per pixel. */
export interface Pixels {
  data: Uint8Array;
  width: number;
  height: number;
  channels: 1 | 2 | 3 | 4;
}

/** Decodes an original into pixels, turned as its EXIF orientation says and converted to sRGB. */
export type Decoder = (original: Uint8Array, options: RenderOptions) => Promise<Pixels>;

/** Renders the sizes of one original during one run. */
export interface RenderSession {
  /** Whether opening the session decoded the original. */
  readonly decoded: boolean;
  render(size: Size, planned: Planned): Promise<Rendered>;
  /** Gives back what the session holds. */
  close(): void;
}

export interface SessionRequest extends RenderOptions {
  /** Whether the run has at least two different renders open, so that decoding the original once saves work. */
  decodeOnce: boolean;
  /** Aborted when the caller stops waiting for the session, which then holds nothing. */
  signal: AbortSignal;
}

export type SessionOpener = (original: Uint8Array, request: SessionRequest) => Promise<RenderSession>;

export const decodePixels: Decoder = async (original, options) => {
  const decoder = sharp(original, { failOn: "error", limitInputPixels: options.limitInputPixels });
  const limited = options.timeoutSeconds === undefined ? decoder : decoder.timeout({ seconds: options.timeoutSeconds });
  const { data, info } = await limited.rotate().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
};

async function decodedBytes(original: Uint8Array, limitInputPixels: number | undefined): Promise<number | null> {
  const { width, height, channels, depth, space } = await sharp(original, { failOn: "error", limitInputPixels }).metadata();
  if (depth !== "uchar" || space === "cmyk" || width === undefined || height === undefined || channels === undefined || channels > 4) return null;
  return width * height * (channels < 3 ? channels + 2 : channels);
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

/** Opens render sessions that share one budget of `maxBytes` decoded pixels. A session outside the budget, or without a `decode`, renders every size from the original. */
export function createSessions(renderImage: Renderer, decode: Decoder | null, maxBytes: number): SessionOpener {
  const take = createBudget(maxBytes);
  return async (original, { decodeOnce, signal, ...options }) => {
    const fromOriginal: RenderSession = { decoded: false, render: (size, planned) => renderImage(original, size, planned, options), close: () => {} };
    if (!decodeOnce || decode === null || maxBytes === 0) return fromOriginal;
    const bytes = await decodedBytes(original, options.limitInputPixels);
    if (bytes === null || signal.aborted) return fromOriginal;
    let release = take(bytes);
    if (release === null) return fromOriginal;
    signal.addEventListener("abort", release, { once: true });
    let pixels: Pixels | null;
    try {
      pixels = await decode(original, options);
    } catch (cause) {
      release();
      throw cause;
    }
    if (signal.aborted) return fromOriginal;
    if (pixels.data.byteLength > bytes) {
      release();
      release = take(pixels.data.byteLength);
      if (release === null) return fromOriginal;
    }
    const held = release;
    return {
      decoded: true,
      render: async (size, planned) => {
        if (pixels === null) throw new Error("the render session is closed");
        return renderPixels(pixels, size, planned, options);
      },
      close: () => {
        pixels = null;
        held();
      },
    };
  };
}
