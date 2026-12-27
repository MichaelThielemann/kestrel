import sharp, { type FormatEnum, type Sharp } from "sharp";
import type { MediaFilter } from "@michaelthielemann/kestrel-contracts/media";
import { mediaTypeAllowed } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { PixelCrop } from "./framing.ts";
import type { Pixels } from "./session.ts";
import { extOf } from "./sizes.ts";
import type { Size } from "./sizes.ts";

/** The media types that get variants: every image type except GIF and the XML image types, SVG among them, whose bytes a browser could open as a document. */
export const ELIGIBLE = {
  types: ["image/*"],
  excludeTypes: ["image/gif", "image/*+xml"],
} as const satisfies MediaFilter;

/** Whether a media type gets variants, by the same rule `ELIGIBLE` gives a `media@1` provider; parameters and case are ignored, and a value that is not exactly one media type never does. */
export function eligible(contentType: string): boolean {
  return mediaTypeAllowed(ELIGIBLE.types, ELIGIBLE.excludeTypes, contentType);
}

export interface Rendered {
  data: Uint8Array;
  width: number;
  height: number;
  format: string;
  ext: string;
  contentType: string;
}

const CONTENT_TYPES: Record<string, string> = {
  webp: "image/webp",
  jpeg: "image/jpeg",
  png: "image/png",
  avif: "image/avif",
};

export function contentTypeOf(format: string): string {
  return CONTENT_TYPES[format] ?? `image/${format}`;
}

export interface Planned {
  width: number;
  height: number;
  format: string;
  /** The region of the oriented original to cut before resizing; `null` or missing cuts a `cover` size from the centre. */
  crop?: PixelCrop | null;
}

/** The default for `limitInputPixels`: the number of pixels above which an original is not opened, 52 megapixels. The image library's own limit is 268402689 (16383 x 16383). */
export const DEFAULT_LIMIT_INPUT_PIXELS = 52_000_000;

export interface RenderOptions {
  /** Whole seconds after which the image library abandons the render and it rejects with a message starting `timeout`. */
  timeoutSeconds?: number;
  /** The most pixels (width times height) an original may have; a larger one is rejected from its header, before any pixel is decoded. Defaults to `DEFAULT_LIMIT_INPUT_PIXELS`. */
  limitInputPixels?: number;
  /** Aborted when nobody waits for the render any more, so a renderer can stop its work. Its slot stays taken until the promise settles, at most another `renderTimeoutMs`. */
  signal?: AbortSignal;
}

/** Renders one size of an original. Sizes of one run that give the same picture (same spec, planned dimensions, format and crop) share one call, made with the first size of the group, so a renderer must not depend on `size.name`. */
export type Renderer = (data: Uint8Array, size: Size, planned: Planned, options?: RenderOptions) => Promise<Rendered>;

async function encode(oriented: Sharp, size: Size, planned: Planned): Promise<Rendered> {
  const crop = planned.crop ?? null;
  const pipeline =
    crop === null
      ? oriented.resize({ width: planned.width, height: planned.height, fit: size.fit === "cover" ? "cover" : "fill" })
      : oriented.extract(crop).resize({ width: planned.width, height: planned.height, fit: "fill" });
  const output =
    size.format === "webp"
      ? pipeline.webp({ quality: size.quality })
      : pipeline.toFormat(boundaryCast<keyof FormatEnum>(planned.format, "host"));
  const { data: buffer, info } = await output.toBuffer({ resolveWithObject: true });
  const format = info.format;
  return {
    data: buffer,
    width: info.width,
    height: info.height,
    format,
    ext: extOf(size, format),
    contentType: contentTypeOf(format),
  };
}

function limited(decoder: Sharp, options: RenderOptions): Sharp {
  return options.timeoutSeconds === undefined ? decoder : decoder.timeout({ seconds: options.timeoutSeconds });
}

/** Renders to exactly `planned.width`x`planned.height` in `planned.format`: the plan, not the decoder, decides the output shape. A `planned.crop` is cut from the oriented original first, then stretched to the planned dimensions. */
export async function render(
  data: Uint8Array,
  size: Size,
  planned: Planned,
  options: RenderOptions = {},
): Promise<Rendered> {
  const decoder = sharp(data, {
    failOn: "error",
    limitInputPixels: options.limitInputPixels ?? DEFAULT_LIMIT_INPUT_PIXELS,
  });
  return encode(limited(decoder, options).rotate(), size, planned);
}

/** Renders one size as `render` does, from an original that is already decoded and oriented. */
export async function renderPixels(
  pixels: Pixels,
  size: Size,
  planned: Planned,
  options: RenderOptions = {},
): Promise<Rendered> {
  const { data, width, height, channels } = pixels;
  const decoder = sharp(data, {
    raw: { width, height, channels },
    limitInputPixels: options.limitInputPixels ?? DEFAULT_LIMIT_INPUT_PIXELS,
  });
  return encode(limited(decoder, options), size, planned);
}
