import { CROP_RATIO_TOLERANCE, type Framing, type Rect } from "./framing.ts";

/** The crops a replaced original made a stored framing change, by ratio key. */
export interface FramingRefit {
  /** Crops narrowed to the new picture, around their centre and with their area as far as it fits. */
  limited: string[];
  /** Crops the new picture has no room for. */
  removed: string[];
}

/** The framing for an original of `ow` x `oh`: every crop keeps the ratio of its key in pixels of that picture, so it can be saved again. */
export function refitFraming(framing: Framing, ow: number, oh: number): { framing: Framing; refit: FramingRefit } {
  const crops: Record<string, Rect> = {};
  const refit: FramingRefit = { limited: [], removed: [] };
  for (const [key, rect] of Object.entries(framing.crops)) {
    const [w = 0, h = 0] = key.split(":").map(Number);
    const ratio = w / h;
    if (Math.abs((rect.w * ow) / (rect.h * oh) / ratio - 1) <= CROP_RATIO_TOLERANCE) {
      crops[key] = rect;
      continue;
    }
    let width = Math.sqrt(rect.w * ow * rect.h * oh * ratio);
    let height = width / ratio;
    const fit = Math.min(1, ow / width, oh / height);
    width *= fit;
    height *= fit;
    if (width < 1 || height < 1) {
      refit.removed.push(key);
      continue;
    }
    const left = Math.min(ow - width, Math.max(0, (rect.x + rect.w / 2) * ow - width / 2));
    const top = Math.min(oh - height, Math.max(0, (rect.y + rect.h / 2) * oh - height / 2));
    crops[key] = {
      x: Math.max(0, left / ow),
      y: Math.max(0, top / oh),
      w: Math.min(1, width / ow),
      h: Math.min(1, height / oh),
    };
    refit.limited.push(key);
  }
  return { framing: { focus: framing.focus, crops }, refit };
}
