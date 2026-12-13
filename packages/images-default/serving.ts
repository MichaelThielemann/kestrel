import { mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, extname, relative, resolve as resolvePath, sep } from "node:path";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Images, Variant } from "./types.ts";
import { fileOf, PAGE, versionToken } from "./helpers.ts";
import { VARIANTS } from "./collections.ts";

export function createServing(rt: Runtime) {
  const { config, blobs, db } = rt.env;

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
    for (let offset = 0; ; offset += PAGE) {
      const page = await db.findMany<Variant>(VARIANTS, { state: "done" }, { sort: { id: "asc" }, limit: PAGE, offset });
      if (isErr(page)) return page;
      const hidden = await rt.store.hiddenAmong([...new Set(page.value.items.map((variant) => variant.mediaId))]);
      if (isErr(hidden)) return hidden;
      for (const variant of page.value.items) {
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
        const target = resolvePath(base, media.value.folder, `${media.value.filename}.${variant.size}${extname(variant.key)}`);
        const rel = relative(base, target);
        if (rel.startsWith(`..${sep}`) || rel === ".." || rel === "") throw new Error(`images/default: export target ${target} escapes ${base}`);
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
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, blob.value);
        const updated = new Date(variant.updatedAt);
        await utimes(target, updated, updated);
        written += 1;
      }
      if (page.value.items.length < PAGE) break;
    }
    return ok({ written, skipped });
  };

  const publicPath: Images["publicPath"] = (mediaId, variant) => {
    const path = `${config.publicPath}/${mediaId}/variants/${fileOf(variant)}`;
    const renders = variant.renders ?? 0;
    return renders < 2 ? path : `${path}?v=${versionToken(variant.id, renders)}`;
  };

  const publicCopyEnabled: Images["publicCopyEnabled"] = () => {
    return config.publicCopy !== undefined;
  };

  return { read, exportTo, publicPath, publicCopyEnabled };
}
