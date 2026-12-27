import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** One environment variable that was read while a project loaded and had no value, with the project files that read it (relative to the load root, sorted). */
export interface UnsetEnvRead {
  name: string;
  files: string[];
}

interface Recorder {
  roots: string[];
  reads: Map<string, Set<string>>;
}

/** A running recording; `stop()` ends it and returns what it saw. Calling `stop()` again returns the same result. */
export interface EnvRecording {
  stop(): UnsetEnvRead[];
}

const SELF = fileURLToPath(import.meta.url);
const active: Recorder[] = [];
let installed: { original: NodeJS.ProcessEnv; proxy: NodeJS.ProcessEnv } | undefined;

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function frameFile(line: string): string | undefined {
  const match = /^\s*at (?:.*? \()?(.+?):\d+:\d+\)?$/.exec(line);
  const location = match?.[1]?.replace(/\?[^/]*$/, "");
  if (location === undefined || location.startsWith("node:")) return undefined;
  if (location.startsWith("file://")) {
    try {
      return fileURLToPath(location);
    } catch {
      return undefined;
    }
  }
  return isAbsolute(location) ? location : undefined;
}

function readerFile(): string | undefined {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 32;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  for (const line of stack.split("\n").slice(1)) {
    const file = frameFile(line);
    if (file === undefined || file === SELF) continue;
    return file;
  }
  return undefined;
}

function relativeWithin(file: string, root: string): string | undefined {
  const rel = relative(root, file);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).includes("node_modules") ? undefined : rel;
}

function record(name: string): void {
  const file = readerFile();
  if (file === undefined) return;
  for (const recorder of active) {
    for (const root of recorder.roots) {
      const rel = relativeWithin(file, root);
      if (rel === undefined) continue;
      const files = recorder.reads.get(name) ?? new Set<string>();
      files.add(rel.split(sep).join("/"));
      recorder.reads.set(name, files);
      break;
    }
  }
}

function install(): void {
  if (installed !== undefined) return;
  const original = process.env;
  const proxy = new Proxy(original, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (value === undefined && typeof prop === "string") record(prop);
      return value;
    },
    has(target, prop) {
      const present = Reflect.has(target, prop);
      if (!present && typeof prop === "string") record(prop);
      return present;
    },
    getOwnPropertyDescriptor(target, prop) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, prop);
      if (descriptor === undefined && typeof prop === "string") record(prop);
      return descriptor;
    },
  });
  installed = { original, proxy };
  process.env = proxy;
}

function uninstall(): void {
  if (installed === undefined) return;
  process.env = installed.original;
  installed = undefined;
}

function toReads(reads: ReadonlyMap<string, ReadonlySet<string>>): UnsetEnvRead[] {
  return [...reads.entries()]
    .map(([name, files]) => ({ name, files: [...files].sort() }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Starts recording which environment variables without a value the code of the project below `root`
 * reads. `process.env` is replaced by a recording proxy until `stop()` ends the last running
 * recording, which puts the original object back. A read counts when the innermost stack frame
 * outside Node itself is a file below `root` that is not inside a `node_modules` directory.
 */
export function startEnvRecording(root: string): EnvRecording {
  const recorder: Recorder = { roots: [...new Set([root, realpathOrSelf(root)])], reads: new Map() };
  active.push(recorder);
  install();
  let stopped: UnsetEnvRead[] | undefined;
  return {
    stop() {
      if (stopped !== undefined) return stopped;
      const index = active.indexOf(recorder);
      if (index >= 0) active.splice(index, 1);
      if (active.length === 0) uninstall();
      stopped = toReads(recorder.reads);
      return stopped;
    },
  };
}

/** Runs `body` under a recording rooted at `root`; the recording ends, and `process.env` is restored, also when `body` throws. */
export async function recordEnvReads<T>(
  root: string,
  body: () => Promise<T>,
): Promise<{ value: T; unset: UnsetEnvRead[] }> {
  const recording = startEnvRecording(root);
  try {
    const value = await body();
    return { value, unset: recording.stop() };
  } finally {
    recording.stop();
  }
}

/** Merges recorded reads of several loads into one list: one entry per name, files united, sorted by name. */
export function mergeUnsetEnv(...lists: readonly (readonly UnsetEnvRead[] | undefined)[]): UnsetEnvRead[] {
  const merged = new Map<string, Set<string>>();
  for (const list of lists) {
    for (const read of list ?? []) {
      const files = merged.get(read.name) ?? new Set<string>();
      for (const file of read.files) files.add(file);
      merged.set(read.name, files);
    }
  }
  return toReads(merged);
}

/** The sentence both `kestrel check` and `kestrel upgrade check` use to name unset variables. */
export function describeUnsetEnv(reads: readonly UnsetEnvRead[]): string {
  const list = reads.map((read) => `${read.name} (${read.files.join(", ")})`).join(", ");
  return `the project reads environment variables that are not set during this run: ${list}; the result holds only for this assignment of the variables`;
}
