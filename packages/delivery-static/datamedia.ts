import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { ImageVariants, ImageView } from "@michaelthielemann/kestrel-contracts/images";
import type { MediaFile, MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView, MediaViewItem } from "@michaelthielemann/kestrel-contracts/media-view";
import { unobserved } from "@michaelthielemann/kestrel/reads";
import type { DataMedia } from "./data-format.ts";
import type { DataSource } from "./dataplan.ts";
import { nextTurn } from "./encoding.ts";
import { chunks, unread } from "./helpers.ts";
import { stoppedFailure } from "./ownedfiles.ts";

const MEDIA_CHUNK = 200;

/** The content type a reference to a file of the media library names. */
export const MEDIA_TYPE = "media";

/** What of a {@link DataMedia} is filled for every file, as field grants. */
export const MEDIA_PATHS: readonly string[] = [
  "id",
  "path",
  "filename",
  "contentType",
  "size",
  "width",
  "height",
  "alt",
  "title",
  "description",
  "provenance.origin",
  "textOrigin.alt.kind",
  "textOrigin.title.kind",
  "textOrigin.description.kind",
];

/** What of a {@link DataMedia} only a provider of `images@1` fills, as field grants. */
export const IMAGE_PATHS: readonly string[] = [
  "focus",
  "framing.width",
  "framing.height",
  "variants[].size",
  "variants[].width",
  "variants[].height",
  "variants[].format",
  "variants[].path",
  "variants[].crop",
];

/** The providers that describe files of the media library. */
export interface MediaProviders {
  media: MediaFiles | undefined;
  mediaView: MediaView | undefined;
  /** Without it no file has variants. */
  images: ImageVariants | undefined;
}

/** The public files among `ids` as an entry shows them in `locale`, by id. */
export type ReadMedia = (
  ids: readonly string[],
  locale: string,
) => Promise<Result<Map<string, DataMedia>, KestrelError>>;

function dataMediaOf(file: MediaFile, view: MediaViewItem, picture: ImageView | undefined): DataMedia {
  const { alt, title, description } = view.textOrigin;
  const kindOf = (by: typeof alt): DataMedia["textOrigin"]["alt"] => (by === null ? null : { kind: by.kind });
  return {
    id: file.id,
    path: view.path,
    filename: file.filename,
    contentType: file.contentType,
    size: file.size,
    width: file.width,
    height: file.height,
    alt: view.alt,
    title: view.title,
    description: view.description,
    provenance: { origin: view.provenance.origin },
    textOrigin: { alt: kindOf(alt), title: kindOf(title), description: kindOf(description) },
    focus:
      picture?.focus == null
        ? null
        : { x: picture.focus.x, y: picture.focus.y, w: picture.focus.w, h: picture.focus.h },
    framing: { width: picture?.framing.width ?? null, height: picture?.framing.height ?? null },
    variants: (picture?.variants ?? []).map(({ size, width, height, format, path, crop }) => ({
      size,
      width,
      height,
      format,
      path,
      crop: crop === null ? null : { left: crop.left, top: crop.top, width: crop.width, height: crop.height },
    })),
  };
}

const none = async (): Promise<Result<never[], never>> => ok([]);

/** Reads files of the media library in batches, each file once. A file the public may not see is left out. */
export function createReadMedia(providers: MediaProviders, stopping: () => boolean): ReadMedia {
  const { media, mediaView, images } = providers;
  return async (ids, locale) => {
    const found = new Map<string, DataMedia>();
    if (media === undefined || mediaView === undefined) return ok(found);
    for (const chunk of chunks([...new Set(ids)], MEDIA_CHUNK)) {
      if (stopping()) return err(stoppedFailure());
      const [views, files, pictures] = await unobserved(() =>
        Promise.all([
          mediaView.viewsOf(chunk, locale === "" ? {} : { locale }),
          media.files(chunk),
          images === undefined ? none() : images.picturesOf(chunk),
        ]),
      );
      if (isErr(views))
        return err(unread(views.error, "media-view@1", "the public view of files of the media library"));
      if (isErr(files)) return err(unread(files.error, "media@1", "files of the media library"));
      if (isErr(pictures)) return err(unread(pictures.error, "images@1", "the sizes of files of the media library"));
      const fileOf = new Map(files.value.map((file) => [file.id, file]));
      const pictureOf = new Map(pictures.value.map((picture) => [picture.id, picture]));
      for (const view of views.value) {
        const file = fileOf.get(view.id);
        if (file !== undefined) found.set(view.id, dataMediaOf(file, view, pictureOf.get(view.id)));
      }
      await nextTurn();
    }
    return ok(found);
  };
}

/** The fields of each collection that name files of the media library, as a message shows them. */
export function mediaFieldsOf(sources: ReadonlyMap<string, DataSource>): string[] {
  return [...sources].flatMap(([type, { media }]) =>
    media.length === 0 ? [] : [`${type}: ${media.map(({ path }) => JSON.stringify(path)).join(", ")}`],
  );
}

/** Throws when a data file names files of the media library and no provider can describe them in every language it is written in. */
export async function checkMediaProviders(
  sources: ReadonlyMap<string, DataSource>,
  providers: MediaProviders,
  locales: readonly string[],
): Promise<void> {
  const named = mediaFieldsOf(sources);
  if (named.length === 0) return;
  const { media, mediaView } = providers;
  const missing = [...(media === undefined ? ["media@1"] : []), ...(mediaView === undefined ? ["media-view@1"] : [])];
  if (missing.length > 0)
    throw new Error(
      `delivery/static: data.collections names files of the media library (${named.join("; ")}), but no module provides ${missing.join(", ")}; add one that provides it, such as media/default, or take the fields out`,
    );
  for (const locale of locales) {
    const known = await mediaView?.viewsOf([], locale === "" ? {} : { locale });
    if (known === undefined || !isErr(known)) continue;
    if (known.error.code !== "VALIDATION")
      throw new Error(
        `delivery/static: cannot check the languages of the media module for data.collections (${named.join("; ")}), because it does not answer; start again once it does`,
        { cause: known.error },
      );
    throw new Error(
      `delivery/static: the media module does not know the language ${JSON.stringify(locale)}, in which data.collections writes files of the media library (${named.join("; ")}): ${known.error.message}; add ${JSON.stringify(locale)} to its languages, such as locales of media/default, or take the fields out`,
    );
  }
}
