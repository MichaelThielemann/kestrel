import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { closeSync, rmSync } from "node:fs";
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

function attempt(action: () => void): void {
  try {
    action();
  } catch {
    return;
  }
}

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

/**
 * Opens a temporary file in the directory of `target`. While it is open, SIGINT and SIGTERM remove it before the
 * process ends the way the signal would have ended it.
 */
export async function pendingFile(target: string): Promise<PendingFile> {
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString("hex")}.part`);
  const handle = await open(temp, "wx");
  const hash = createHash("sha256");
  let size = 0;
  let closed = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    attempt(() => closeSync(handle.fd));
    attempt(() => rmSync(temp, { force: true }));
    release();
    process.kill(process.pid, signal);
  };
  const release = (): void => {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.close();
  };
  return {
    async append(data) {
      hash.update(data);
      size += data.length;
      await handle.writeFile(data);
    },
    get size() {
      return size;
    },
    digest: () => hash.digest("hex"),
    async commit() {
      try {
        await close();
        await rename(temp, target);
      } finally {
        release();
      }
    },
    async discard() {
      try {
        await close();
        await rm(temp, { force: true });
      } finally {
        release();
      }
    },
  };
}
