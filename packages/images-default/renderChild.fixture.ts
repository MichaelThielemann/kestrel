import { renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { render } from "./generate.ts";
import { OVER_LIMIT_SIGNAL, serveRenders } from "./renderServer.ts";
import { decodePixels, type Decoder } from "./session.ts";

function once(what: string): boolean {
  try {
    rmSync(join(tmpdir(), `kestrel-render-${process.ppid}-${what}`));
    return true;
  } catch {
    return false;
  }
}

const CEILING = 50;
const held: Uint8Array[] = [];
let answerWith: unknown;

function grow(): void {
  setInterval(() => {
    if (held.length < CEILING) held.push(new Uint8Array(8 * 1024 * 1024).fill(1));
  }, 5);
}

function misbehave(how: string, id: number): void {
  if (how === "abort") process.abort();
  if (how === "killed") process.kill(process.pid, "SIGKILL");
  if (how === "exit") process.exit(0);
  if (how === "stuck") for (;;) void how;
  if (how === "leaves") {
    process.removeAllListeners("disconnect");
    process.send = () => true;
    process.disconnect();
    setInterval(() => {}, 1000);
  }
  if (how === "greedy-answers") {
    process.send?.({
      kind: "answer",
      id,
      value: {
        data: new Uint8Array(8 * 1024 * 1024),
        width: 1,
        height: 1,
        format: "webp",
        ext: "webp",
        contentType: "image/webp",
      },
    });
    grow();
  }
  if (how === "greedy-unknown-signal") {
    const kill = process.kill.bind(process);
    process.kill = (pid, signal) => {
      if (signal === OVER_LIMIT_SIGNAL) throw new TypeError(`Unknown signal: ${signal}`);
      return kill(pid, signal);
    };
  }
  if (how !== "hang" && how !== "greedy" && how !== "greedy-unknown-signal") return;
  process.send = () => true;
  if (how === "hang") setInterval(() => {}, 1000);
  else grow();
}

const decode: Decoder = async (original, options) => {
  if (once("decode")) process.abort();
  if (!once("first-decode") && once("second-decode")) process.abort();
  if (once("decode-hangs")) await new Promise(() => {});
  if (once("decode-greedy")) {
    grow();
    await new Promise(() => {});
  }
  return decodePixels(original, options);
};

if (once("start")) process.exit(7);
if (once("starts-late")) await new Promise((resolve) => setTimeout(resolve, 2500));
if (once("never-ready")) process.send = () => true;
const send = process.send?.bind(process);
const WRONG: Record<string, (id: number) => unknown> = {
  "answers-null": () => null,
  "answers-text": () => "done",
  "answers-unknown-kind": (id) => ({ kind: "progress", id }),
  "answers-without-data": (id) => ({
    kind: "answer",
    id,
    value: { width: 1, height: 1, format: "webp", ext: "webp", contentType: "image/webp" },
  }),
  "answers-nothing": (id) => ({ kind: "answer", id }),
  "answers-another-request": (id) => ({ kind: "answer", id: id + 1, value: true }),
  "fails-without-text": (id) => ({ kind: "failure", id }),
};
process.on("message", (message: { kind: string; id: number; size?: { name: string } }) => {
  const wrong = WRONG[message.size?.name ?? ""];
  if (wrong !== undefined) {
    process.send = () => true;
    answerWith = wrong(message.id);
    send?.(answerWith);
  }
  if (message.kind === "header" && (once("header") || once("header-again"))) process.abort();
  if (message.kind === "header" && once("header-hangs")) misbehave("hang", message.id);
  if (message.kind !== "render") return;
  misbehave(message.size?.name ?? "", message.id);
  if (once("render")) process.abort();
});
serveRenders(render, decode);
if (once("report-cache")) {
  const report = join(tmpdir(), `kestrel-render-${process.ppid}-cache`);
  writeFileSync(`${report}.part`, JSON.stringify(sharp.cache()));
  renameSync(`${report}.part`, report);
}
