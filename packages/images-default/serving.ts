import { stat, utimes, writeFile } from "node:fs/promises";
import { dirname, extname, relative, resolve as resolvePath, sep } from "node:path";
import type { ImageView } from "@michaelthielemann/kestrel-contracts/images";
import { createDirectory } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { noteRead, unobserved } from "@michaelthielemann/kestrel/reads";
import { err, isErr, ok } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Images, Variant } from "./types.ts";
import { attachedOf } from "./attached.ts";
import { eligible } from "./generate.ts";
import { fileOf, PAGE, unread, versionToken } from "./helpers.ts";
import { VARIANTS } from "./collections.ts";

export function createServing(rt: Runtime) {
  const { config, blobs, db, library } = rt.env;

  const read: Images["read"] = async (mediaId, file) => {
    const hidden = await rt.store.isHidden(mediaId);
    if (isErr(hidden)) return hidden;
    if (hidden.value) return ok(null);
    const media = await rt.store.readMedia(mediaId);
    if (isErr(media)) return media;
    if (media.value === null) return ok(null);
    const owner = await rt.store.ownerOf(mediaId, file);
    if (isErr(owner)) return owner;
    if (owner.value.row === null && owner.value.retired === null) return ok(null);
    const content = await rt.copies.contentFor(media.value, owner.value.row);
    if (isErr(content)) return content;
    if (content.value === null) return ok(null);
    const { data, contentType, rendered } = content.value;
    return ok({ data, contentType, fallback: !rendered, variant: rendered ? "done" : "original" });
  };

  const exportTo: Images["exportTo"] = async (dir) => {
    const base = resolvePath(dir);
    let written = 0;
    let skipped = 0;
    const walked = await eachPage<Variant, KestrelError>(
      db,
      VARIANTS,
      { filter: { state: "done" }, pageSize: PAGE },
      async (variants) => {
        const hidden = await rt.store.hiddenAmong([...new Set(variants.map((variant) => variant.mediaId))]);
        if (isErr(hidden)) return hidden;
        for (const variant of variants) {
          if (hidden.value.has(variant.mediaId)) {
            skipped += 1;
            continue;
          }
          const media = await rt.store.readMedia(variant.mediaId);
          if (isErr(media)) return media;
          if (media.value === null) {
            skipped += 1;
            continue;
          }
          const target = resolvePath(
            base,
            media.value.folder,
            `${media.value.filename}.${variant.size}${extname(variant.key)}`,
          );
          const rel = relative(base, target);
          if (rel.startsWith(`..${sep}`) || rel === ".." || rel === "")
            throw new Error(`images/default: export target ${target} escapes ${base}`);
          const existing = await stat(target).catch((cause: NodeJS.ErrnoException) => {
            if (cause.code === "ENOENT") return null;
            throw cause;
          });
          if (existing && existing.size === variant.bytes && existing.mtimeMs >= variant.updatedAt) {
            skipped += 1;
            continue;
          }
          const blob = await blobs.get(variant.key);
          if (isErr(blob)) return blob;
          if (blob.value === null) {
            skipped += 1;
            continue;
          }
          await createDirectory(dirname(target));
          await writeFile(target, blob.value);
          const updated = new Date(variant.updatedAt);
          await utimes(target, updated, updated);
          written += 1;
        }
        return ok();
      },
    );
    return isErr(walked) ? walked : ok({ written, skipped });
  };

  const publicPath: Images["publicPath"] = (mediaId, variant) => {
    const path = `${config.publicPath}/${mediaId}/variants/${fileOf(variant)}`;
    const renders = variant.renders ?? 0;
    return renders < 2 ? path : `${path}?v=${versionToken(variant.id, renders)}`;
  };

  const picturesOf: Images["picturesOf"] = async (ids) => {
    const unique = [...new Set(ids)];
    for (const id of unique) noteRead({ kind: "document", type: "media", id });
    const files = await unobserved(() => library.files(unique));
    if (isErr(files)) return files;
    const pictures = files.value.filter((file) => eligible(file.contentType)).map((file) => file.id);
    const hidden = await rt.store.hiddenAmong(pictures);
    if (isErr(hidden)) return err(unread(hidden.error, "which pictures are hidden"));
    const rows = await rt.store.variantsOf(pictures);
    if (isErr(rows)) return err(unread(rows.error, "the sizes of pictures"));
    const framings = await rt.store.framingsOf(pictures, rows.value);
    if (isErr(framings)) return err(unread(framings.error, "the focus of pictures"));
    return ok(
      pictures.flatMap((id): ImageView[] => {
        const stored = {
          rows: rows.value.get(id) ?? [],
          framing: framings.value.get(id),
          hidden: hidden.value.has(id),
          eligible: true,
        };
        const { variants: attached, focus, framing } = attachedOf(stored, (row) => publicPath(id, row));
        const variants = attached.filter(({ width, height }) => width > 0 && height > 0);
        if (variants.length === 0) return [];
        return [
          {
            id,
            focus,
            framing: { width: framing.width, height: framing.height },
            variants: variants.map(({ size, width, height, format, path, crop }) => ({
              size,
              width,
              height,
              format,
              path,
              crop,
            })),
          },
        ];
      }),
    );
  };

  const publicCopyEnabled: Images["publicCopyEnabled"] = () => {
    return config.publicCopy !== undefined;
  };

  return { picturesOf, read, exportTo, publicPath, publicCopyEnabled };
}
