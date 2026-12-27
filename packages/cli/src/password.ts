import type { Readable, Writable } from "node:stream";

interface TtyInput extends Readable {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

function lineFromPipe(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

async function readAll(input: Readable): Promise<string> {
  input.setEncoding("utf8");
  let text = "";
  for await (const chunk of input) text += String(chunk);
  return text;
}

function readHidden(source: TtyInput, output: Writable, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    output.write(prompt);
    let typed = "";
    const finish = (error?: Error): void => {
      source.off("data", onData);
      source.setRawMode?.(false);
      source.pause();
      output.write("\n");
      if (error === undefined) resolve(typed);
      else reject(error);
    };
    const onData = (data: Buffer | string): void => {
      for (const char of data.toString("utf8")) {
        if (char === "\r" || char === "\n" || char === "\u0004") return finish();
        if (char === "\u0003") return finish(new Error("cancelled"));
        if (char === "\u007f" || char === "\b") typed = typed.slice(0, -1);
        else typed += char;
      }
    };
    source.setRawMode?.(true);
    source.resume();
    source.on("data", onData);
  });
}

/**
 * Reads a password without ever echoing it. On a terminal it asks twice and refuses a mismatch; from a
 * pipe it takes the first line. Resolves to `undefined` when the two entries differ.
 */
export async function readPassword(input: TtyInput, output: Writable): Promise<string | undefined> {
  if (input.isTTY !== true) return lineFromPipe(await readAll(input));
  const first = await readHidden(input, output, "New password: ");
  const second = await readHidden(input, output, "Repeat the password: ");
  return first === second ? first : undefined;
}

/**
 * Reads secrets one after the other without echoing them: on a terminal each after its prompt, from a pipe one line
 * each, in order. A line the pipe does not hold reads as the empty string.
 */
export function secretReader(input: TtyInput, output: Writable): (prompt: string) => Promise<string> {
  let lines: Promise<string[]> | undefined;
  let next = 0;
  return async (prompt) => {
    if (input.isTTY === true) return readHidden(input, output, prompt);
    lines ??= readAll(input).then((text) =>
      text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)),
    );
    return (await lines)[next++] ?? "";
  };
}
