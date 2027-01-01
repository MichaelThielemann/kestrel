import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { attachedOf } from "./attached.ts";
import type { FramingView, StampedFramingView } from "./framed.ts";
import { eligible } from "./generate.ts";
import type { Images, VariantCounts } from "./impl.ts";

const ZERO_VARIANT_COUNTS: VariantCounts = { done: 0, pending: 0, error: 0, failed: 0 };

function readerView(view: StampedFramingView | undefined, signedIn: boolean): FramingView | undefined {
  if (view === undefined || signedIn) return view;
  return { focus: view.focus, crops: view.crops, width: view.width, height: view.height, ratios: view.ratios };
}

/** Adds to each media item what the module holds of it: variants, framing and the count of variants per state. */
export async function attachTo(
  images: Images,
  items: ReadonlyArray<Record<string, unknown>>,
  signedIn: boolean,
): Promise<Result<Array<Record<string, unknown>>, KestrelError>> {
  const ids = items.map((item) => item.id).filter((id): id is string => typeof id === "string");
  const byMedia = await images.variantsOf(ids);
  if (isErr(byMedia)) return byMedia;
  const views = await images.framingsOf(ids);
  if (isErr(views)) return views;
  const counts = await images.variantCounts(ids);
  if (isErr(counts)) return counts;
  const hidden = await images.hidden(ids);
  if (isErr(hidden)) return hidden;
  return ok(
    items.map((item) => {
      const id = typeof item.id === "string" ? item.id : undefined;
      const stored = {
        rows: id === undefined ? [] : (byMedia.value.get(id) ?? []),
        framing: id === undefined ? undefined : readerView(views.value.get(id), signedIn),
        hidden: id !== undefined && hidden.value.has(id),
        eligible: typeof item.contentType !== "string" || eligible(item.contentType),
      };
      const variantCounts = (id === undefined ? undefined : counts.value.get(id)) ?? ZERO_VARIANT_COUNTS;
      return { ...item, ...attachedOf(stored, (row) => images.publicPath(row.mediaId, row)), variantCounts };
    }),
  );
}
