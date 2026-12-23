import sharp from "sharp";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Planned, Renderer, RenderOptions } from "./generate.ts";
import { orientedOriginalDimensions } from "./plan.ts";
import { createSessions, type Decoder, type RenderSession, type Watch } from "./session.ts";
import type { Size } from "./sizes.ts";

const MEMORY_CHECK_MS = 20;
const LAST_WORD_MS = 10;
const MB = 1024 * 1024;

/** What the server passes to a render process at its start, as JSON in its first argument. */
export interface RenderSettings {
  decodeOnceMaxBytes: number;
  memoryLimitMb?: number;
}

/** What the server asks of a render process. `close` has no answer. */
export type RenderRequest =
  | { kind: "open"; original: Uint8Array; decodeOnce: boolean; options: RenderOptions }
  | { kind: "render"; size: Size; planned: Planned }
  | { kind: "header"; original: Uint8Array; limitInputPixels: number }
  | { kind: "ping" }
  | { kind: "close" };

/** A request with the number its answer carries. */
export type NumberedRequest = RenderRequest & { id: number };

/** What a render process sends: once that it is ready, then one answer per request, and `over-limit` before it ends itself over its memory limit. */
export type RenderMessage = { kind: "ready" } | { kind: "over-limit" } | { kind: "answer"; id: number; value: unknown } | { kind: "failure"; id: number; message: string };

function endNow(): void {
  process.kill(process.pid, "SIGKILL");
}

/** Runs the render side of a process that the server started with an IPC channel: answers its requests until the channel closes, and then ends, whatever it is doing. */
export function serveRenders(renderImage: Renderer, decode: Decoder): void {
  const settings = boundaryCast<RenderSettings>(JSON.parse(process.argv[2] ?? "{}"), "json");
  const open = createSessions(renderImage, decode, settings.decodeOnceMaxBytes);
  let session: RenderSession | null = null;
  sharp.cache(false);

  const send = (message: RenderMessage): void => {
    process.send?.(message, undefined, undefined, (cause) => {
      if (cause !== null) endNow();
    });
  };

  async function answer(request: RenderRequest): Promise<unknown> {
    const watch: Watch = { signal: new AbortController().signal, started: () => {} };
    if (request.kind === "ping") return undefined;
    if (request.kind === "header") return orientedOriginalDimensions(request.original, request.limitInputPixels);
    if (request.kind === "render") {
      if (session === null) throw new Error("no picture is open");
      return session.render(request.size, request.planned, watch);
    }
    session?.close();
    session = null;
    if (request.kind === "close") return undefined;
    session = await open(request.original, { ...request.options, ...watch, decodeOnce: request.decodeOnce });
    return session.decoded;
  }

  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {});
  process.on("disconnect", endNow);
  const { memoryLimitMb } = settings;
  if (memoryLimitMb !== undefined) {
    const check = setInterval(() => {
      if (process.memoryUsage.rss() <= memoryLimitMb * MB) return;
      clearInterval(check);
      setTimeout(endNow, LAST_WORD_MS);
      const last: RenderMessage = { kind: "over-limit" };
      process.send?.(last, undefined, undefined, endNow);
    }, MEMORY_CHECK_MS);
  }
  process.on("message", (message) => {
    const request = boundaryCast<NumberedRequest>(message, "host");
    answer(request).then(
      (value) => {
        if (request.kind !== "close") send({ kind: "answer", id: request.id, value });
      },
      (cause: unknown) => send({ kind: "failure", id: request.id, message: cause instanceof Error ? cause.message : String(cause) }),
    );
  });
  if (process.connected) send({ kind: "ready" });
  else endNow();
}
