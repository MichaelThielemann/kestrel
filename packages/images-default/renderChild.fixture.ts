import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "./generate.ts";
import { serveRenders } from "./renderServer.ts";
import { decodePixels, type Decoder } from "./session.ts";

function once(what: string): boolean {
  try {
    rmSync(join(tmpdir(), `kestrel-render-${process.ppid}-${what}`));
    return true;
  } catch {
    return false;
  }
}

const held: Uint8Array[] = [];

function misbehave(how: string): void {
  if (how === "abort") process.abort();
  if (how === "killed") process.kill(process.pid, "SIGKILL");
  if (how === "exit") process.exit(0);
  if (how === "stuck") for (;;) void how;
  if (how !== "hang" && how !== "greedy") return;
  process.send = () => true;
  if (how === "greedy") setInterval(() => held.push(new Uint8Array(8 * 1024 * 1024).fill(1)), 5);
  else setInterval(() => {}, 1000);
}

const decode: Decoder = async (original, options) => {
  if (once("decode")) process.abort();
  if (once("decode-hangs")) await new Promise(() => {});
  return decodePixels(original, options);
};

if (once("start")) process.exit(7);
if (once("starts-late")) await new Promise((resolve) => setTimeout(resolve, 2500));
process.on("message", (message: { kind: string; size?: { name: string } }) => {
  if (message.kind === "header" && (once("header") || once("header-again"))) process.abort();
  if (message.kind === "header" && once("header-hangs")) misbehave("hang");
  if (message.kind !== "render") return;
  misbehave(message.size?.name ?? "");
  if (once("render")) process.abort();
});
serveRenders(render, decode);
