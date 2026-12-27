import { fork, type ChildProcess } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { RenderCrashed, type LostProcessCode } from "./failureCodes.ts";
import type { Rendered } from "./generate.ts";
import { errorMessage } from "./helpers.ts";
import { OVER_LIMIT_SIGNAL, type NumberedRequest, type RenderRequest, type RenderSettings } from "./renderServer.ts";
import type { SessionOpener } from "./session.ts";

/** How long a render process may take from its start until it is ready. */
export const START_LIMIT_MS = 15_000;

/** How long a render process without work is kept for the next one. */
export const IDLE_LIMIT_MS = 30_000;

/** The environment variables a render process gets, where the server has them: the settings of the allocator, the threads and the image library, its protection against untrusted formats among them, and the folder for temporary files. */
export const RENDER_ENVIRONMENT = [
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "MALLOC_ARENA_MAX",
  "MALLOC_CONF",
  "MALLOC_MMAP_THRESHOLD_",
  "MALLOC_TRIM_THRESHOLD_",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "UV_THREADPOOL_SIZE",
  "VIPS_BLOCK_UNTRUSTED",
  "VIPS_CONCURRENCY",
  "VIPS_DISC_THRESHOLD",
  "VIPS_MAX_COORD",
] as const;

export interface RenderProcessOptions extends RenderSettings {
  /** The time limit of reading a header. */
  headerLimitMs: number;
  /** The file a render process runs. */
  file?: string;
  startLimitMs?: number;
  idleLimitMs?: number;
}

/** The render processes of one instance. */
export interface RenderProcesses {
  /** Opens a session in a process of its own, which serves no other picture until the session is closed. */
  open: SessionOpener;
  /** The oriented dimensions of an original, or `null` when it cannot be decoded; rejects when two processes in a row ended over it. */
  header(original: Uint8Array, limitInputPixels: number): Promise<{ width: number; height: number } | null>;
  /** Ends every process and starts no further one. */
  close: () => Promise<void>;
}

/** The file a render process runs: `renderChild` beside this one, with the same ending. */
export function renderFile(): string {
  return fileURLToPath(
    import.meta.url.endsWith(".ts")
      ? new URL("./renderChild.ts", import.meta.url)
      : new URL("./renderChild.js", import.meta.url),
  );
}

function environment(): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const name of RENDER_ENVIRONMENT) {
    const value = process.env[name];
    if (value !== undefined) kept[name] = value;
  }
  return kept;
}

function offerToTheKernel(pid: number | undefined): void {
  if (process.platform !== "linux" || pid === undefined) return;
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, "1000");
  } catch {
    void 0;
  }
}

const MISFIT = "the render process sent an answer that does not fit its request";

type Fits<T> = (value: unknown) => value is T;
type Dimensions = { width: number; height: number };

const isNothing: Fits<undefined> = (value) => value === undefined;
const isBoolean: Fits<boolean> = (value) => typeof value === "boolean";
const isHeader: Fits<Dimensions | null> = (value): value is Dimensions | null =>
  value === null || (isRecord(value) && Number.isSafeInteger(value.width) && Number.isSafeInteger(value.height));
const isRendered: Fits<Rendered> = (value): value is Rendered =>
  isRecord(value) &&
  value.data instanceof Uint8Array &&
  typeof value.width === "number" &&
  typeof value.height === "number" &&
  typeof value.format === "string" &&
  typeof value.ext === "string" &&
  typeof value.contentType === "string";

interface Child {
  readonly ended: boolean;
  ask<T>(request: RenderRequest, fits: Fits<T>, signal: AbortSignal): Promise<T>;
  tell(request: RenderRequest): void;
  busy(): boolean;
  hold(held: boolean): void;
  ready: Promise<void>;
  kill(): void;
  exited: Promise<void>;
}

function forkChild(file: string, settings: RenderSettings): ChildProcess {
  try {
    return fork(file, [JSON.stringify(settings)], {
      env: environment(),
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
  } catch (cause) {
    throw new RenderCrashed(`the render process could not be started: ${errorMessage(cause)}`);
  }
}

function startChild(file: string, settings: RenderSettings): Child {
  const child = forkChild(file, settings);
  offerToTheKernel(child.pid);
  const waiting = new Map<number, { answer: (value: unknown) => boolean; reject: (cause: Error) => void }>();
  let lastId = 0;
  let ended: RenderCrashed | null = null;
  let disconnected = false;
  let becomeReady: () => void = () => {};
  let failStart: (cause: Error) => void = () => {};
  let leave: () => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    becomeReady = resolve;
    failStart = reject;
  });
  ready.catch(() => undefined);
  const exited = new Promise<void>((resolve) => {
    leave = resolve;
  });
  const kill = (): void => {
    child.kill("SIGKILL");
  };
  const end = (reason: string, code?: LostProcessCode): void => {
    ended ??= new RenderCrashed(reason, code);
    failStart(ended);
    for (const { reject } of waiting.values()) reject(ended);
    waiting.clear();
  };
  const misfit = (): void => {
    end(MISFIT);
    kill();
  };
  child.on("message", (message: unknown) => {
    if (!isRecord(message)) {
      misfit();
      return;
    }
    if (message.kind === "ready") {
      becomeReady();
      return;
    }
    const asked = typeof message.id === "number" ? waiting.get(message.id) : undefined;
    if (asked !== undefined && message.kind === "failure" && typeof message.message === "string")
      asked.reject(new Error(message.message));
    else if (asked === undefined || message.kind !== "answer" || !asked.answer(message.value)) misfit();
  });
  child.on("error", (cause) => {
    end(`the render process failed: ${cause.message}`);
    kill();
    if (child.pid === undefined) leave();
  });
  child.on("exit", (code, signal) => {
    if (signal === OVER_LIMIT_SIGNAL && settings.memoryLimitMb !== undefined)
      end(`the render process went over memoryLimitMb (${settings.memoryLimitMb} MB)`, "render-over-memory");
    else
      end(
        signal === null
          ? `the render process ended with exit code ${code}`
          : `the render process was ended by ${signal}`,
      );
    leave();
  });
  child.on("disconnect", () => {
    disconnected = true;
    kill();
  });
  const post = (request: RenderRequest, id: number): void => {
    const numbered: NumberedRequest = { ...request, id };
    child.send(numbered, (cause) => {
      if (cause !== null) kill();
    });
  };
  return {
    get ended() {
      return ended !== null || disconnected;
    },
    ask: async <T>(request: RenderRequest, fits: Fits<T>, signal: AbortSignal): Promise<T> => {
      if (ended !== null) throw ended;
      const id = (lastId += 1);
      signal.addEventListener("abort", kill, { once: true });
      if (signal.aborted) kill();
      try {
        return await new Promise<T>((resolve, reject) => {
          const answer = (value: unknown): boolean => {
            if (!fits(value)) return false;
            resolve(value);
            return true;
          };
          waiting.set(id, { answer, reject });
          post(request, id);
        });
      } finally {
        waiting.delete(id);
        signal.removeEventListener("abort", kill);
      }
    },
    tell: (request) => {
      if (ended === null) post(request, 0);
    },
    busy: () => waiting.size > 0,
    hold: (held) => {
      if (ended !== null) return;
      if (held) {
        child.ref();
        child.channel?.ref();
      } else {
        child.unref();
        child.channel?.unref();
      }
    },
    ready,
    kill,
    exited,
  };
}

/** Starts the render processes of one instance and waits until a first one is ready, so an instance that cannot render fails at its start. One process serves one picture at a time; a further one starts when all are busy, and one without work ends after a while. */
export async function startRenderProcesses({
  headerLimitMs,
  file = renderFile(),
  startLimitMs = START_LIMIT_MS,
  idleLimitMs = IDLE_LIMIT_MS,
  ...settings
}: RenderProcessOptions): Promise<RenderProcesses> {
  if (!existsSync(file)) {
    throw new Error(
      `images/default: isolation.process is on, but the file of the render process is missing: ${file} – a bundler or a copy of the installation left it out; keep it in the folder of the module's other files together with the files and packages it imports, or turn isolation.process off`,
    );
  }
  const children = new Set<Child>();
  const idle: Array<{ child: Child; timer: ReturnType<typeof setTimeout> }> = [];
  let closing = false;
  let lastHeader: Promise<unknown> = Promise.resolve();

  async function start(): Promise<Child> {
    const child = startChild(file, settings);
    children.add(child);
    void child.exited.then(() => children.delete(child));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new RenderCrashed(`the render process was not ready after ${startLimitMs / 1000} s`)),
        startLimitMs,
      );
    });
    try {
      await Promise.race([child.ready, late]);
      return child;
    } catch (cause) {
      child.kill();
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  }

  async function take(): Promise<Child> {
    for (let kept = idle.pop(); kept !== undefined; kept = idle.pop()) {
      clearTimeout(kept.timer);
      kept.child.hold(true);
      try {
        await kept.child.ask({ kind: "ping" }, isNothing, AbortSignal.timeout(startLimitMs));
        return kept.child;
      } catch {
        kept.child.kill();
      }
    }
    if (closing) throw new Error("images are shutting down");
    return start();
  }

  function giveBack(child: Child): void {
    if (child.ended) return;
    if (closing || child.busy()) {
      child.kill();
      return;
    }
    child.hold(false);
    const timer = setTimeout(() => {
      const at = idle.findIndex((kept) => kept.child === child);
      if (at !== -1) idle.splice(at, 1);
      child.kill();
    }, idleLimitMs);
    timer.unref();
    idle.push({ child, timer });
  }

  const open: SessionOpener = async (original, { decodeOnce, signal, started, ...options }) => {
    const child = await take();
    started();
    let decoded: boolean;
    try {
      decoded = await child.ask({ kind: "open", original, decodeOnce, options }, isBoolean, signal);
    } catch (cause) {
      giveBack(child);
      throw cause;
    }
    let closed = false;
    return {
      decoded,
      get lost() {
        return child.ended;
      },
      render: async (size, planned, watch) => {
        watch.started();
        return child.ask({ kind: "render", size, planned }, isRendered, watch.signal);
      },
      close: () => {
        if (closed) return;
        closed = true;
        child.tell({ kind: "close" });
        giveBack(child);
      },
    };
  };

  async function readHeader(
    original: Uint8Array,
    limitInputPixels: number,
  ): Promise<{ width: number; height: number } | null> {
    const child = await take();
    try {
      return await child.ask(
        { kind: "header", original, limitInputPixels },
        isHeader,
        AbortSignal.timeout(headerLimitMs),
      );
    } finally {
      giveBack(child);
    }
  }

  const header: RenderProcesses["header"] = (original, limitInputPixels) => {
    const read = lastHeader
      .then(() => readHeader(original, limitInputPixels))
      .catch((cause: unknown) => {
        if (cause instanceof RenderCrashed) return readHeader(original, limitInputPixels);
        throw cause;
      });
    lastHeader = read.catch(() => undefined);
    return read;
  };

  const close = async (): Promise<void> => {
    closing = true;
    for (const { timer } of idle.splice(0)) clearTimeout(timer);
    const left = [...children];
    for (const child of left) {
      child.hold(true);
      child.kill();
    }
    await Promise.all(left.map((child) => child.exited));
  };

  try {
    giveBack(await start());
  } catch (cause) {
    throw new Error(
      `images/default: isolation.process is on, but the render process does not start: ${errorMessage(cause)}; its file is ${file}, and what it wrote is in this process's error output`,
      { cause },
    );
  }
  return { open, header, close };
}
