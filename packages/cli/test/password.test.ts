import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readPassword } from "../src/password.ts";

function terminal(): PassThrough & { isTTY: true; setRawMode: (mode: boolean) => void; raw: boolean[] } {
  const raw: boolean[] = [];
  return Object.assign(new PassThrough(), {
    isTTY: true as const,
    raw,
    setRawMode: (mode: boolean) => void raw.push(mode),
  });
}

describe("readPassword", () => {
  it("takes the first line of a pipe", async () => {
    const input = new PassThrough();
    input.end("first line\r\nsecond line\n");
    expect(await readPassword(input, new PassThrough())).toBe("first line");
  });

  it("asks twice on a terminal, never echoes what is typed and honours backspace", async () => {
    const input = terminal();
    const output = new PassThrough();
    const shown: string[] = [];
    output.on("data", (chunk: Buffer) => shown.push(chunk.toString("utf8")));
    const pending = readPassword(input, output);
    input.write("secrex\u007ft-pw\r");
    await new Promise((r) => setTimeout(r, 10));
    input.write("secret-pw\n");
    expect(await pending).toBe("secret-pw");
    expect(shown.join("")).not.toContain("secret");
    expect(input.raw).toEqual([true, false, true, false]);
  });

  it("answers undefined when the two entries differ", async () => {
    const input = terminal();
    const pending = readPassword(input, new PassThrough());
    input.write("one\n");
    await new Promise((r) => setTimeout(r, 10));
    input.write("two\n");
    expect(await pending).toBeUndefined();
  });

  it("rejects when cancelled with Ctrl-C and restores the terminal mode", async () => {
    const input = terminal();
    const pending = readPassword(input, new PassThrough());
    input.write("ab\u0003");
    await expect(pending).rejects.toThrow("cancelled");
    expect(input.raw).toEqual([true, false]);
  });
});
