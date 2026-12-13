import type { Runtime } from "./runtime.ts";
import type { Media } from "./types.ts";

export function createEngine(rt: Runtime) {
  const api: Media = { upload: rt.uploads.upload, uploadWithId: rt.uploads.uploadWithId, planImport: rt.uploads.planImport, get: rt.reads.get, list: rt.reads.list, byIds: rt.reads.byIds, folders: rt.editing.folders, update: rt.editing.update, read: rt.reads.read, serveFile: rt.reads.serveFile, file: rt.reads.file, files: rt.reads.files, load: rt.reads.load, scan: rt.reads.scan, count: rt.reads.count, remove: rt.removal.removeItem, createFolder: rt.editing.createFolder, renameFolder: rt.editing.renameFolder, folderItems: rt.editing.folderItems, removeFolder: rt.editing.removeFolder, trash: rt.trash.trash, trashFolder: rt.trash.trashFolder, restore: rt.trash.restore, listTrash: rt.trash.listTrash, trashIds: rt.trash.trashIds, selectTrash: rt.trash.selectTrash, purge: rt.trash.purge, stripStored: rt.maintenance.stripStored, metadataStatus: rt.maintenance.metadataStatus, reconcile: rt.maintenance.reconcile, syncPublic: rt.maintenance.syncPublic, toPublicItem: rt.reads.toPublicItem, publicCopyEnabled: rt.maintenance.publicCopyEnabled, anonymousListAllowed: rt.reads.anonymousListAllowed, listLimits: rt.reads.listLimits, sanitizesSvg: rt.maintenance.sanitizesSvg, attach: rt.lifecycle.attach, exportTo: rt.maintenance.exportTo };

  return { api };
}
