import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { KestrelError, Result } from "./errors.ts";

/** A rectangle in fractions (0 to 1) of the original as it is displayed, after its orientation is applied. */
export interface ImageRect {
  /** The left edge. */
  x: number;
  /** The upper edge. */
  y: number;
  /** The width; `0` together with `h` makes the rectangle a point. */
  w: number;
  /** The height. */
  h: number;
}

/** A rectangle in whole pixels of the original as it is displayed, after its orientation is applied. */
export interface ImageCrop {
  /** The distance of the left edge from the left edge of the original. */
  left: number;
  /** The distance of the upper edge from the upper edge of the original. */
  top: number;
  /** The width of the part, at least 1. */
  width: number;
  /** The height of the part, at least 1. */
  height: number;
}

/**
 * One size of a picture. While it is listed, `path` answers a picture. Until the size is rendered that may be the
 * original, and while it is rendered again the previous render; `width`, `height` and `format` are those of the
 * finished size and need not describe the bytes until then.
 */
export interface ImageVariant {
  /** The name of the size, unique within a picture. */
  size: string;
  /** The width of the finished size in pixels, a whole number of at least 1. */
  width: number;
  /** The height of the finished size in pixels, as `width`. */
  height: number;
  /** The format of the finished size, the subtype of its media type: `webp`, or the format of the original for a size that keeps it, such as `jpeg`, `png` or `avif`. */
  format: string;
  /** Where the provider serves the size: from the root of the site, starting with `/`, without a scheme or host. It may carry a query, and it changes whenever a later render puts other bytes there. */
  path: string;
  /** The part of the original the last finished render shows; `null` for the whole picture, for the cut around the centre up to a pixel per edge, and before the first render. */
  crop: ImageCrop | null;
}

/** A picture with its sizes. */
export interface ImageView {
  /** The id of the picture's file, as in `media@1`. */
  id: string;
  /** The area every cut size keeps in view; `null` when none was chosen. */
  focus: ImageRect | null;
  /** The dimensions of the original as it is displayed, in pixels, each `null` while it is unknown. `width` and `height` of `media@1` are those before the orientation is applied. */
  framing: { width: number | null; height: number | null };
  /** The sizes whose path has bytes and whose dimensions are known, at least one, in the same order at every call while nothing changed. */
  variants: ImageVariant[];
}

/**
 * The sizes a provider renders of pictures. It does not say whether visitors may see a picture; `media-view@1` does.
 * Every call answers from the store, never from a cache kept across calls. A provider should note a `document` read
 * of type `media` per id asked (`@michaelthielemann/kestrel/reads`).
 */
export interface ImageVariants {
  /**
   * The pictures among `ids` with at least one size to list, each once, in the order of its first occurrence. Left
   * out: every other id, a picture the provider hides, and one whose dimensions it does not know, as when it cannot
   * read the picture. Of such a picture a caller has the file from `media@1` and its path and texts from
   * `media-view@1`, and no sizes to choose from. Takes any number of ids.
   */
  picturesOf(ids: readonly string[]): Promise<Result<ImageView[], KestrelError<"TRANSIENT">>>;
}

export const IMAGES = defineContract<ImageVariants>()("images@1", ["picturesOf"]);
