import { deflateSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { crc32, inflateMember, nameProblem, openArchive, type ByteSource, type Member } from "./zip.ts";

const LIMITS = { maxEntries: 100, maxUncompressedBytes: 1024 * 1024 };
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

function memory(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    async read(offset, length) {
      return { ok: true, bytes: bytes.slice(offset, offset + length) };
    },
  };
}

interface RawEntry {
  name: string | Uint8Array;
  data: Uint8Array;
  method?: number;
  size?: number;
  crc?: number;
  flags?: number;
  madeBy?: number;
  external?: number;
  extra?: Uint8Array;
  localName?: string;
  localMethod?: number;
}

function rawZip(
  entries: readonly RawEntry[],
  options: { eocdEntries?: number; zip64Locator?: boolean; trailing?: Uint8Array } = {},
): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = typeof entry.name === "string" ? text(entry.name) : entry.name;
    const localName = entry.localName === undefined ? name : text(entry.localName);
    const method = entry.method ?? 0;
    const compressed = method === 8 ? deflateSync(entry.data) : entry.data;
    const size = entry.size ?? entry.data.length;
    const crc = entry.crc ?? crc32(0, entry.data);
    const extra = entry.extra ?? new Uint8Array(0);
    const local = new Uint8Array(30 + localName.length + extra.length + compressed.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, entry.flags ?? 0x0800, true);
    lv.setUint16(8, entry.localMethod ?? method, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, localName.length, true);
    lv.setUint16(28, extra.length, true);
    local.set(localName, 30);
    local.set(extra, 30 + localName.length);
    local.set(compressed, 30 + localName.length + extra.length);
    const central = new Uint8Array(46 + name.length + extra.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, entry.madeBy ?? 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, entry.flags ?? 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, extra.length, true);
    cv.setUint32(38, entry.external ?? 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    central.set(extra, 46 + name.length);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const locator = options.zip64Locator === true ? new Uint8Array(20) : new Uint8Array(0);
  if (options.zip64Locator === true) new DataView(locator.buffer).setUint32(0, 0x07064b50, true);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, options.eocdEntries ?? entries.length, true);
  ev.setUint16(10, options.eocdEntries ?? entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, locator, eocd, options.trailing ?? new Uint8Array(0)];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function refusalOf(bytes: Uint8Array, limits = LIMITS): Promise<string> {
  const opened = await openArchive(memory(bytes), limits);
  if ("ok" in opened) throw new Error("the archive was accepted");
  if ("error" in opened) throw new Error(opened.error.message);
  return opened.refused;
}

function refusedText(read: { data: Uint8Array[] } | { refused: string }): string {
  return "refused" in read ? read.refused : "accepted";
}

async function inflateAll(bytes: Uint8Array, limits = LIMITS): Promise<{ data: Uint8Array[] } | { refused: string }> {
  const source = memory(bytes);
  const opened = await openArchive(source, limits);
  if (!("ok" in opened)) return "refused" in opened ? opened : { refused: opened.error.message };
  const budget = { total: limits.maxUncompressedBytes, remaining: limits.maxUncompressedBytes };
  const data: Uint8Array[] = [];
  for (const member of opened.members) {
    const chunks: number[] = [];
    const failed = await inflateMember(source, member, budget, async (chunk) => {
      chunks.push(...chunk);
      return null;
    });
    if (failed !== null) return "refused" in failed ? failed : { refused: failed.error.message };
    data.push(Uint8Array.from(chunks));
  }
  return { data };
}

describe("member names", () => {
  it.each([
    ["../evil.jsonl", '".", ".." or empty segment'],
    ["content/../../etc/passwd", '".", ".." or empty segment'],
    ["/etc/passwd", "absolute"],
    ["content\\pages.jsonl", "backslash"],
    ["C:/windows/system.ini", "drive letter"],
    ["users\u0000.jsonl", "control character"],
    ["content//pages.jsonl", "empty segment"],
    ["Cafe\u0301.jsonl", "NFC"],
  ])("refuses %j", (name, problem) => {
    expect(nameProblem(name)).toContain(problem);
  });

  it("accepts the names of the format", () => {
    for (const name of ["manifest.json", "content/pages.jsonl", "media.jsonl", "users.jsonl", "files/0", "files/12"])
      expect(nameProblem(name)).toBeNull();
  });
});

describe("reading a ZIP archive", () => {
  it("reads stored and deflated members written by fflate", async () => {
    const archive = zipSync({ "a.txt": [text("hello"), { level: 0 }], "b.txt": text("world ".repeat(20)) });
    const read = await inflateAll(archive);
    expect("data" in read && read.data.map((bytes) => new TextDecoder().decode(bytes))).toEqual([
      "hello",
      "world ".repeat(20),
    ]);
  });

  it("refuses traversal names before any byte is inflated", async () => {
    expect(await refusalOf(zipSync({ "../../outside.txt": text("x") }))).toContain("not allowed");
  });

  it("refuses duplicate names, also when only the letter case differs", async () => {
    expect(
      await refusalOf(
        rawZip([
          { name: "users.jsonl", data: text("a") },
          { name: "users.jsonl", data: text("b") },
        ]),
      ),
    ).toContain("occurs twice");
    expect(await refusalOf(zipSync({ "users.jsonl": text("a"), "USERS.jsonl": text("b") }))).toContain("occurs twice");
  });

  it("refuses a name that is not valid UTF-8", async () => {
    expect(await refusalOf(rawZip([{ name: Uint8Array.from([0x66, 0xff, 0x66]), data: text("x") }]))).toContain(
      "UTF-8",
    );
  });

  it("refuses a symbolic link", async () => {
    expect(
      await refusalOf(
        rawZip([{ name: "link", data: text("/etc/passwd"), madeBy: (3 << 8) | 20, external: (0o120777 << 16) >>> 0 }]),
      ),
    ).toContain("symbolic link");
  });

  it("refuses encrypted members and unknown compression methods", async () => {
    expect(await refusalOf(rawZip([{ name: "a", data: text("x"), flags: 0x0801 }]))).toContain("encrypted");
    expect(await refusalOf(rawZip([{ name: "a", data: text("x"), method: 12 }]))).toContain("compression method 12");
  });

  it("refuses ZIP64 records", async () => {
    const extra = new Uint8Array(20);
    new DataView(extra.buffer).setUint16(0, 0x0001, true);
    new DataView(extra.buffer).setUint16(2, 16, true);
    expect(await refusalOf(rawZip([{ name: "a", data: text("x"), extra }]))).toContain("ZIP64");
    expect(await refusalOf(rawZip([{ name: "a", data: text("x") }], { zip64Locator: true }))).toContain("ZIP64");
  });

  it("refuses a local header that disagrees with the central directory", async () => {
    expect(await refusalOf(rawZip([{ name: "a.txt", data: text("x"), localName: "b.txt" }]))).toContain("disagrees");
    expect(await refusalOf(rawZip([{ name: "a.txt", data: text("x"), method: 8, localMethod: 0 }]))).toContain(
      "disagrees",
    );
  });

  it("refuses more members than maxEntries", async () => {
    expect(
      await refusalOf(zipSync({ a: text("1"), b: text("2"), c: text("3") }), { ...LIMITS, maxEntries: 2 }),
    ).toContain("at most 2");
  });

  it("refuses data after the end record and a truncated archive", async () => {
    const archive = zipSync({ "a.txt": text("hello") });
    expect(await refusalOf(Uint8Array.from([...archive, 1, 2, 3]))).toContain("end of central directory");
    expect(await refusalOf(archive.slice(0, archive.length - 10))).toContain("end of central directory");
  });

  it("refuses a member that inflates past its declared size", async () => {
    const bomb = new Uint8Array(200_000);
    const read = await inflateAll(rawZip([{ name: "bomb", data: bomb, method: 8, size: 1000 }]));
    expect(refusedText(read)).toContain("past its declared size");
  });

  it("refuses a declared ratio above 100", async () => {
    expect(await refusalOf(rawZip([{ name: "bomb", data: new Uint8Array(500_000), method: 8 }]))).toContain(
      "ratio above 100",
    );
  });

  it("refuses an archive that inflates past maxUncompressedBytes in total", async () => {
    const archive = zipSync({
      a: [new Uint8Array(3000).fill(65), { level: 0 }],
      b: [new Uint8Array(3000).fill(66), { level: 0 }],
    });
    expect(refusedText(await inflateAll(archive, { ...LIMITS, maxUncompressedBytes: 5000 }))).toBe(
      "the archive unpacks to more than 5000 bytes",
    );
  });

  it("refuses a central directory larger than its entries can need before reading it, and long names or extra fields", async () => {
    const archive = rawZip([{ name: "a", data: text("x") }]);
    const copy = archive.slice();
    const view = new DataView(copy.buffer);
    const eocd = copy.length - 22;
    view.setUint32(eocd + 12, 100_000, true);
    view.setUint32(eocd + 16, eocd, true);
    const padded = Uint8Array.from([...new Uint8Array(100_000), ...copy]);
    expect(await refusalOf(padded)).toContain("central directory is larger");
    expect(await refusalOf(rawZip([{ name: "n".repeat(256), data: text("x") }]))).toContain("longer than 255");
    expect(await refusalOf(rawZip([{ name: "a", data: text("x"), extra: new Uint8Array(300) }]))).toContain(
      "extra fields",
    );
  });

  it("refuses a member whose CRC32 differs and one shorter than declared", async () => {
    expect(refusedText(await inflateAll(rawZip([{ name: "a", data: text("hello"), crc: 1 }])))).toContain("CRC32");
    expect(refusedText(await inflateAll(rawZip([{ name: "a", data: text("hello"), method: 8, size: 6 }])))).toContain(
      "shorter",
    );
  });

  it("refuses members that overlap", async () => {
    const archive = rawZip([
      { name: "a", data: text("hello") },
      { name: "b", data: text("world") },
    ]);
    const copy = archive.slice();
    const view = new DataView(copy.buffer);
    const second = copy.length - 22 - (46 + 1);
    view.setUint32(second + 42, 10, true);
    const refusal = await refusalOf(copy);
    expect(refusal).toMatch(/overlaps|local header/);
  });

  it("refuses deflate data that is cut off", async () => {
    const data = text("some text that deflates ".repeat(50));
    const compressed = deflateSync(data);
    const member: Member = {
      name: "cut",
      method: 8,
      crc: crc32(0, data),
      compressedSize: compressed.length - 5,
      size: data.length,
      dataStart: 0,
    };
    const failed = await inflateMember(
      memory(compressed.slice(0, compressed.length - 5)),
      member,
      { total: 1e6, remaining: 1e6 },
      async () => null,
    );
    expect(failed && "refused" in failed && failed.refused).toMatch(/not valid deflate|shorter|truncated/);
  });
});
