import { Inflate } from "fflate";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { TransferLimit } from "./reasons.ts";

/** Why reading an archive stopped: `refused` for a file this module does not take, `error` for a store that failed. */
export type ReadFailure = { refused: string; limit?: TransferLimit } | { error: KestrelError };

/** Bytes read by position, a part at a time; the module's upload parts in the blobstore are one. */
export interface ByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: KestrelError }>;
}

/** One member of an archive as its central directory lists it, checked against its local header. */
export interface Member {
  name: string;
  method: 0 | 8;
  crc: number;
  compressedSize: number;
  size: number;
  dataStart: number;
}

/** The limits an archive is read within. */
export interface ArchiveLimits {
  maxEntries: number;
  maxUncompressedBytes: number;
}

const EOCD = 0x06054b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_RATIO = 100;
const CHUNK = 16 * 1024;
const ZIP64_EXTRA = 0x0001;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const UNIX = 3;
const MAX_NAME_BYTES = 255;
const MAX_HEADER_EXTRA_BYTES = 256;
const MAX_CENTRAL_RECORD_BYTES = 46 + MAX_NAME_BYTES + MAX_HEADER_EXTRA_BYTES;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Folds `data` into a running CRC32; start with 0. */
export function crc32(crc: number, data: Uint8Array): number {
  let c = ~crc >>> 0;
  for (const byte of data) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return ~c >>> 0;
}

const refused = (message: string, limit?: TransferLimit): { refused: string; limit?: TransferLimit } =>
  limit === undefined ? { refused: message } : { refused: message, limit };
const decoder = new TextDecoder("utf-8", { fatal: true });

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function hasZip64Extra(extra: Uint8Array): boolean {
  const data = view(extra);
  for (let at = 0; at + 4 <= extra.length;) {
    if (data.getUint16(at, true) === ZIP64_EXTRA) return true;
    at += 4 + data.getUint16(at + 2, true);
  }
  return false;
}

/** Why `name` cannot be a member name, or `null`: absolute, `..` or empty segments, backslashes, drive letters, control characters, not NFC. */
export function nameProblem(name: string): string | null {
  if (name === "") return "an empty member name";
  if (name.startsWith("/")) return `the absolute member name "${name}"`;
  if (name.includes("\\")) return `a backslash in the member name "${name}"`;
  if (/^[A-Za-z]:/.test(name)) return `a drive letter in the member name "${name}"`;
  if (
    [...name].some((char) => {
      const code = char.charCodeAt(0);
      return code < 0x20 || (code >= 0x7f && code <= 0x9f);
    })
  )
    return `a control character in the member name ${JSON.stringify(name)}`;
  if (name.split("/").some((segment) => segment === ".." || segment === "." || segment === ""))
    return `a ".", ".." or empty segment in the member name "${name}"`;
  if (name.normalize("NFC") !== name) return `the member name "${name}" is not in Unicode NFC`;
  return null;
}

function decodeName(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

async function readTail(
  source: ByteSource,
): Promise<{ ok: true; centralOffset: number; centralSize: number; entries: number; eocdAt: number } | ReadFailure> {
  if (source.size < 22) return refused("the file is too short to be a ZIP archive");
  const tailLength = Math.min(source.size, 22 + 0xffff + 20);
  const tailStart = source.size - tailLength;
  const tail = await source.read(tailStart, tailLength);
  if (!tail.ok) return { error: tail.error };
  const data = view(tail.bytes);
  for (let at = tail.bytes.length - 22; at >= 0; at--) {
    if (data.getUint32(at, true) !== EOCD) continue;
    const commentLength = data.getUint16(at + 20, true);
    if (at + 22 + commentLength !== tail.bytes.length) continue;
    if (at >= 20 && data.getUint32(at - 20, true) === EOCD64_LOCATOR) return refused("ZIP64 records are not supported");
    const disk = data.getUint16(at + 4, true);
    const centralDisk = data.getUint16(at + 6, true);
    const onDisk = data.getUint16(at + 8, true);
    const entries = data.getUint16(at + 10, true);
    const centralSize = data.getUint32(at + 12, true);
    const centralOffset = data.getUint32(at + 16, true);
    if (entries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff)
      return refused("ZIP64 records are not supported");
    if (disk !== 0 || centralDisk !== 0 || onDisk !== entries)
      return refused("archives split over several disks are not supported");
    const eocdAt = tailStart + at;
    if (centralOffset + centralSize !== eocdAt)
      return refused("the central directory does not end where the archive's end record begins");
    return { ok: true, centralOffset, centralSize, entries, eocdAt };
  }
  return refused("no end of central directory record; the file is not a ZIP archive or it is truncated");
}

function parseCentral(
  bytes: Uint8Array,
  entries: number,
  limits: ArchiveLimits,
):
  | { ok: true; members: Array<Member & { localOffset: number; flags: number; nameBytes: Uint8Array }> }
  | { refused: string; limit?: TransferLimit } {
  const data = view(bytes);
  const members: Array<Member & { localOffset: number; flags: number; nameBytes: Uint8Array }> = [];
  const seen = new Set<string>();
  let at = 0;
  for (let index = 0; index < entries; index++) {
    if (at + 46 > bytes.length || data.getUint32(at, true) !== CENTRAL)
      return refused("the central directory is damaged");
    const madeBy = data.getUint16(at + 4, true);
    const flags = data.getUint16(at + 8, true);
    const method = data.getUint16(at + 10, true);
    const crc = data.getUint32(at + 16, true);
    const compressedSize = data.getUint32(at + 20, true);
    const size = data.getUint32(at + 24, true);
    const nameLength = data.getUint16(at + 28, true);
    const extraLength = data.getUint16(at + 30, true);
    const commentLength = data.getUint16(at + 32, true);
    const external = data.getUint32(at + 38, true);
    const localOffset = data.getUint32(at + 42, true);
    if (nameLength > MAX_NAME_BYTES) return refused(`a member name is longer than ${MAX_NAME_BYTES} bytes`);
    if (extraLength + commentLength > MAX_HEADER_EXTRA_BYTES)
      return refused(`a member carries more than ${MAX_HEADER_EXTRA_BYTES} bytes of extra fields and comment`);
    const end = at + 46 + nameLength + extraLength + commentLength;
    if (end > bytes.length) return refused("the central directory is damaged");
    const nameBytes = bytes.subarray(at + 46, at + 46 + nameLength);
    const extra = bytes.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength);
    at = end;
    const name = decodeName(nameBytes);
    if (name === null) return refused("a member name is not valid UTF-8");
    const problem = nameProblem(name);
    if (problem !== null) return refused(`${problem} is not allowed`);
    const folded = name.toLowerCase();
    if (seen.has(folded)) return refused(`the member name "${name}" occurs twice (letter case ignored)`);
    seen.add(folded);
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) return refused(`the member "${name}" is encrypted`);
    if (method !== 0 && method !== 8)
      return refused(`the member "${name}" uses compression method ${method}; only stored and deflate are supported`);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff || hasZip64Extra(extra))
      return refused("ZIP64 records are not supported");
    if (madeBy >> 8 === UNIX && ((external >>> 16) & S_IFMT) === S_IFLNK)
      return refused(`the member "${name}" is a symbolic link`);
    if (method === 0 && compressedSize !== size) return refused(`the stored member "${name}" declares different sizes`);
    if (size > MAX_RATIO * Math.max(compressedSize, 1))
      return refused(`the member "${name}" declares a compression ratio above ${MAX_RATIO}`);
    members.push({ name, method, crc, compressedSize, size, dataStart: 0, localOffset, flags, nameBytes });
  }
  if (at !== bytes.length) return refused("the central directory holds more than its entries");
  if (members.length > limits.maxEntries)
    return refused(`the archive has ${members.length} members; at most ${limits.maxEntries} are allowed`, "maxEntries");
  return { ok: true, members };
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/**
 * Reads the directory of a ZIP archive and checks every member's local header against it. Refuses ZIP64 records,
 * split archives, encryption, methods other than stored and deflate, symbolic links, unsafe or duplicate names
 * (letter case ignored), members that overlap or lie outside the archive, a header that disagrees with the
 * directory, and more members than `maxEntries`.
 */
export async function openArchive(
  source: ByteSource,
  limits: ArchiveLimits,
): Promise<{ ok: true; members: Member[] } | ReadFailure> {
  if (source.size > 0xfffffffe) return refused("ZIP64 records are not supported");
  const tail = await readTail(source);
  if (!("ok" in tail)) return tail;
  if (tail.entries > limits.maxEntries)
    return refused(`the archive has ${tail.entries} members; at most ${limits.maxEntries} are allowed`, "maxEntries");
  if (tail.centralSize > tail.entries * MAX_CENTRAL_RECORD_BYTES)
    return refused(
      `the central directory is larger than ${tail.entries} entries need; names of at most ${MAX_NAME_BYTES} bytes and ${MAX_HEADER_EXTRA_BYTES} bytes of extra fields and comment per member are allowed`,
    );
  const central = await source.read(tail.centralOffset, tail.centralSize);
  if (!central.ok) return { error: central.error };
  const parsed = parseCentral(central.bytes, tail.entries, limits);
  if (!("ok" in parsed)) return parsed;
  const ordered = [...parsed.members].sort((left, right) => left.localOffset - right.localOffset);
  const members: Member[] = [];
  for (const [index, member] of ordered.entries()) {
    const header = await source.read(member.localOffset, Math.min(30, source.size - member.localOffset));
    if (!header.ok) return { error: header.error };
    const data = view(header.bytes);
    if (header.bytes.length < 30 || data.getUint32(0, true) !== LOCAL)
      return refused(`the local header of "${member.name}" is missing`);
    const flags = data.getUint16(6, true);
    const method = data.getUint16(8, true);
    const nameLength = data.getUint16(26, true);
    const extraLength = data.getUint16(28, true);
    if (nameLength > MAX_NAME_BYTES || extraLength > MAX_HEADER_EXTRA_BYTES)
      return refused(`the local header of "${member.name}" disagrees with the central directory`);
    const rest = await source.read(member.localOffset + 30, nameLength + extraLength);
    if (!rest.ok) return { error: rest.error };
    const nameBytes = rest.bytes.subarray(0, nameLength);
    const extra = rest.bytes.subarray(nameLength);
    const descriptor = (member.flags & 0x0008) !== 0;
    const sizesAgree = descriptor
      ? [data.getUint32(14, true), data.getUint32(18, true), data.getUint32(22, true)].every(
          (value, at) => value === 0 || value === [member.crc, member.compressedSize, member.size][at],
        )
      : data.getUint32(14, true) === member.crc &&
        data.getUint32(18, true) === member.compressedSize &&
        data.getUint32(22, true) === member.size;
    if (flags !== member.flags || method !== member.method || !sameBytes(nameBytes, member.nameBytes) || !sizesAgree)
      return refused(`the local header of "${member.name}" disagrees with the central directory`);
    if (hasZip64Extra(extra)) return refused("ZIP64 records are not supported");
    const dataStart = member.localOffset + 30 + nameLength + extraLength;
    const dataEnd = dataStart + member.compressedSize + (descriptor ? 16 : 0);
    const next = ordered[index + 1]?.localOffset ?? tail.centralOffset;
    if (dataStart + member.compressedSize > next || (!descriptor && dataEnd > next))
      return refused(`the member "${member.name}" overlaps another member or the central directory`);
    members.push({
      name: member.name,
      method: member.method,
      crc: member.crc,
      compressedSize: member.compressedSize,
      size: member.size,
      dataStart,
    });
  }
  return { ok: true, members };
}

/** How many bytes the members of an archive may inflate to together, and how many of them are left. */
export interface Budget {
  readonly total: number;
  remaining: number;
}

/**
 * Inflates one member chunk by chunk into `sink`, counting the bytes as they come: refuses a member that inflates
 * past its declared size, past a ratio of 100 or past `budget.remaining`, one that ends short of its declared size,
 * and one whose CRC32 differs. `sink` answers a refusal of its own or `null`.
 */
export async function inflateMember(
  source: ByteSource,
  member: Member,
  budget: Budget,
  sink: (chunk: Uint8Array) => Promise<ReadFailure | null>,
): Promise<ReadFailure | null> {
  const limit = Math.min(member.size, MAX_RATIO * Math.max(member.compressedSize, 1));
  let produced = 0;
  let crc = 0;
  let pending: Uint8Array[] = [];
  let overflow: string | null = null;
  let overflowLimit: string | null = null;
  const accept = (chunk: Uint8Array): void => {
    produced += chunk.length;
    if (produced > limit) overflow = `the member "${member.name}" inflates past its declared size`;
    else if (produced > budget.remaining) overflowLimit = "maxUncompressedBytes";
    else pending.push(chunk);
  };
  const inflater = member.method === 8 ? new Inflate((chunk) => accept(chunk)) : null;
  let ended = false;
  for (let offset = 0; offset < member.compressedSize; offset += CHUNK) {
    const length = Math.min(CHUNK, member.compressedSize - offset);
    const read = await source.read(member.dataStart + offset, length);
    if (!read.ok) return { error: read.error };
    const last = offset + length >= member.compressedSize;
    try {
      if (inflater === null) accept(read.bytes);
      else inflater.push(read.bytes, last);
    } catch {
      return refused(`the member "${member.name}" is not valid deflate data`);
    }
    if (overflow !== null) return refused(overflow);
    if (overflowLimit !== null) return refused(`the archive unpacks to more than ${budget.total} bytes`, overflowLimit);
    for (const chunk of pending) {
      crc = crc32(crc, chunk);
      const problem = await sink(chunk);
      if (problem !== null) return problem;
    }
    pending = [];
    ended = last;
  }
  if (inflater !== null && member.compressedSize === 0)
    return refused(`the member "${member.name}" is not valid deflate data`);
  if (!ended && member.compressedSize > 0) return refused(`the member "${member.name}" is truncated`);
  if (produced !== member.size) return refused(`the member "${member.name}" is shorter than its declared size`);
  if (crc !== member.crc) return refused(`the member "${member.name}" fails its CRC32 check`);
  budget.remaining -= produced;
  return null;
}
