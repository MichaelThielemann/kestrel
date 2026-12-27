import type { FramingView } from "./framed.ts";
import { parseCrop, type PixelCrop } from "./framing.ts";
import type { Variant } from "./types.ts";

/** A size of a picture as `images.attach` answers it. */
export interface AttachedVariant {
  size: string;
  width: number;
  height: number;
  format: string;
  bytes: number;
  state: "pending" | "done" | "error" | "failed";
  path: string;
  crop: PixelCrop | null;
}

/** What this module knows of one file for a reader. */
export interface Attached {
  /** Whether the file can be shown: its picture is not hidden, and every size has bytes at its path. */
  available: boolean;
  /** The sizes with bytes at their paths, by name; none for a hidden picture. */
  variants: AttachedVariant[];
  focus: FramingView["focus"];
  framing: FramingView;
}

/** The stored state {@link attachedOf} reads. */
export interface StoredPicture {
  rows: readonly Variant[];
  framing: FramingView | undefined;
  hidden: boolean;
  eligible: boolean;
}

const UNFRAMED: FramingView = { focus: null, crops: {}, width: null, height: null, ratios: [] };

/** What a reader gets of a file, for the step `images.attach` and for `images@1`; `pathOf` answers the public path of a row. */
export function attachedOf(stored: StoredPicture, pathOf: (row: Variant) => string): Attached {
  const rows = stored.hidden ? [] : stored.rows;
  const framing = stored.eligible ? (stored.framing ?? UNFRAMED) : UNFRAMED;
  const variants = rows.flatMap((row): AttachedVariant[] => {
    if (row.state === "planned") return [];
    const crop = typeof row.renderedCrop === "string" ? parseCrop(row.renderedCrop) : null;
    return [
      {
        size: row.size,
        width: row.width,
        height: row.height,
        format: row.format,
        bytes: row.bytes,
        state: row.state,
        path: pathOf(row),
        crop,
      },
    ];
  });
  variants.sort((a, b) => (a.size < b.size ? -1 : a.size > b.size ? 1 : 0));
  return {
    available: !stored.hidden && (!stored.eligible || (rows.length > 0 && variants.length === rows.length)),
    variants,
    focus: framing.focus,
    framing,
  };
}
