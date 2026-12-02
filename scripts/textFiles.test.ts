import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEXT_EXTENSIONS = /\.(ts|js|mjs|cjs|vue|md|json|yml|yaml|sh)$/;

function hasControlCharacter(content: Buffer | string): boolean {
  const text = typeof content === "string" ? content : content.toString("latin1");
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const allowed = code === 0x09 || code === 0x0a || code === 0x0d;
    if ((code < 0x20 && !allowed) || code === 0x7f) return true;
  }
  return false;
}

function trackedTextFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
  return out
    .split("\0")
    .filter((f) => f !== "" && TEXT_EXTENSIONS.test(f) && !f.startsWith("fixtures/"));
}

describe("versioned text files", () => {
  it("flags NUL and other control characters but not tab, LF or CR", () => {
    expect(hasControlCharacter(Buffer.from("a\x00b"))).toBe(true);
    expect(hasControlCharacter(Buffer.from("a\x1Bb"))).toBe(true);
    expect(hasControlCharacter(Buffer.from("a\tb\r\nc\n"))).toBe(false);
  });

  it("contain no control characters besides tab, LF and CR", () => {
    const offenders = trackedTextFiles().filter((f) => hasControlCharacter(readFileSync(join(root, f))));
    expect(offenders).toEqual([]);
  });
});
