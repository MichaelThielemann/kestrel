import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { startRenderProcesses } from "./renderProcess.ts";

const [file, size, ending] = process.argv.slice(2);
if (ending === "early") {
  const mark = join(tmpdir(), `kestrel-render-${process.pid}-starts-late`);
  writeFileSync(mark, "");
  const waiting = setInterval(() => {
    if (existsSync(mark)) return;
    clearInterval(waiting);
    process.stdout.write("starting\n");
  }, 5);
}
const processes = await startRenderProcesses({
  decodeOnceMaxBytes: 0,
  headerLimitMs: 10_000,
  ...(file === undefined || file === "" ? {} : { file }),
});
if (ending === "close") {
  await processes.close();
  process.stdout.write("closed\n");
  process.exit(0);
}
const original = await sharp({ create: { width: 6000, height: 4000, channels: 3, background: "#336699" } })
  .jpeg({ progressive: true })
  .toBuffer();
const watch = { signal: new AbortController().signal, started: () => {} };
const session = await processes.open(original, { decodeOnce: false, ...watch });
const rendering = session.render(
  { name: size ?? "thumb", width: 5000, fit: "inside", format: "webp", quality: 82 },
  { width: 5000, height: 3333, format: "webp" },
  watch,
);
rendering.catch(() => undefined);
setTimeout(() => {
  process.stdout.write("rendering\n");
}, 50);
setTimeout(() => {
  if (ending === "throw") throw new Error("the server crashed");
  if (ending === "exit") process.exit(0);
}, 500);
await rendering;
