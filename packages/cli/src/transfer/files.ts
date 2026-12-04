import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** The size and sha256 checksum of the file at `path`, read as a stream. */
export async function digestOf(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk instanceof Buffer ? chunk : Buffer.from(String(chunk));
    hash.update(bytes);
    size += bytes.length;
  }
  return { size, sha256: hash.digest("hex") };
}

/** Reads `length` bytes of `handle` from `offset`, fewer at the end of the file. */
export async function readPart(handle: FileHandle, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>> {
  const buffer = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.slice(0, filled);
}

/** A file written in pieces next to its target, with a running size and sha256, that becomes the target only on {@link PendingFile.commit}. */
export interface PendingFile {
  append(data: Uint8Array): Promise<void>;
  readonly size: number;
  /** The sha256 of everything appended so far; call once, after the last append. */
  digest(): string;
  commit(): Promise<void>;
  discard(): Promise<void>;
}

/** Opens a temporary file in the directory of `target`. */
export async function pendingFile(target: string): Promise<PendingFile> {
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString("hex")}.part`);
  const handle = await open(temp, "wx");
  const hash = createHash("sha256");
  let size = 0;
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.close();
  };
  return {
    async append(data) {
      hash.update(data);
      size += data.length;
      await handle.write(data);
    },
    get size() {
      return size;
    },
    digest: () => hash.digest("hex"),
    async commit() {
      await close();
      await rename(temp, target);
    },
    async discard() {
      await close();
      await rm(temp, { force: true });
    },
  };
}
