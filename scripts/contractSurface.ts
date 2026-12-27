import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { boundaryCast } from "../packages/core/src/cast.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const CONTRACTS_DIR = join(root, "packages", "contracts");
export const SURFACE_PATH = join(CONTRACTS_DIR, "surface.json");
export const CHANGELOG_PATH = join(root, "CHANGELOG.md");
export const UNRELEASED = "Unreleased";

/** The TypeScript version installed in the workspace. */
export const TOOLCHAIN = ts.version;

/** Top-level files of `packages/contracts/src` that are not part of the frozen surface. Subfolders (`helpers`, `testing`) and unit tests are never part of it. */
export const UNFROZEN_FILES: readonly string[] = ["errors.ts"];

export interface SurfaceEntry {
  /** Hash of the normalized emitted text; null once the file is gone. */
  hash: string | null;
  /** The version since which the file is tracked, or `Unreleased` for a file added after the last release. */
  addedIn: string;
  /** The version in which the hash of a released file changed or the file was removed, or `Unreleased`. */
  changedIn?: string;
  /** Why a changed shared suite keeps the meaning of the contract; the entry then needs no `### Breaking` section. Removed at the release. */
  unchangedMeaning?: string;
}

export interface Surface {
  /** The TypeScript version whose emit the hashes come from. */
  typescript: string;
  entries: Record<string, SurfaceEntry>;
}

export interface TrackedFiles {
  declarations: string[];
  suites: string[];
}

export function trackedFiles(srcDir: string): TrackedFiles {
  const declarations: string[] = [];
  const suites: string[] = [];
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    if (entry.name.endsWith(".contract.test.ts")) suites.push(entry.name);
    else if (!entry.name.endsWith(".test.ts") && !UNFROZEN_FILES.includes(entry.name)) declarations.push(entry.name);
  }
  return { declarations: declarations.sort(), suites: suites.sort() };
}

export function isSuite(file: string): boolean {
  return file.endsWith(".contract.test.ts");
}

export function contractCompilerOptions(contractsDir: string): ts.CompilerOptions {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    join(contractsDir, "tsconfig.json"),
    {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined },
  );
  if (parsed === undefined) throw new Error(`cannot read ${join(contractsDir, "tsconfig.json")}`);
  const options: ts.CompilerOptions = { ...parsed.options, composite: false, incremental: false, noEmit: false };
  delete options.tsBuildInfoFile;
  delete options.outDir;
  delete options.rootDir;
  return options;
}

function normalize(text: string): string {
  return (
    text
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line !== "" && !line.startsWith("//# sourceMappingURL="))
      .join("\n") + "\n"
  );
}

function emitText(program: ts.Program, file: ts.SourceFile, declarations: boolean): string {
  let text: string | undefined;
  program.emit(
    file,
    (name, data) => {
      if (declarations ? name.endsWith(".d.ts") : name.endsWith(".js")) text = data;
    },
    undefined,
    declarations,
  );
  if (text === undefined) throw new Error(`no ${declarations ? "declaration" : "module"} emitted for ${file.fileName}`);
  return text;
}

/**
 * Hashes the declarations of every frozen file and the module text of every shared suite under `srcDir`, emitted
 * without comments and normalized, so a change of a signature or of what a suite asserts changes the hash, and a
 * change of a comment or of whitespace does not. Keys are file names relative to `srcDir`.
 */
export function computeHashes(srcDir: string, options: ts.CompilerOptions): Record<string, string> {
  const { declarations, suites } = trackedFiles(srcDir);
  const effective: ts.CompilerOptions = {
    ...options,
    removeComments: true,
    sourceMap: false,
    declarationMap: false,
    inlineSourceMap: false,
  };
  const declarationOptions: ts.CompilerOptions = { ...effective, declaration: true, emitDeclarationOnly: true };
  const moduleOptions: ts.CompilerOptions = { ...effective, declaration: false, emitDeclarationOnly: false };
  const hashes: Record<string, string> = {};
  const hash = (text: string): string => createHash("sha256").update(normalize(text)).digest("hex");
  const declarationProgram = ts.createProgram(
    declarations.map((file) => join(srcDir, file)),
    declarationOptions,
  );
  for (const file of declarations) {
    const source = declarationProgram.getSourceFile(join(srcDir, file));
    if (source === undefined) throw new Error(`${file} is not part of the program`);
    hashes[file] = hash(emitText(declarationProgram, source, true));
  }
  const moduleProgram = ts.createProgram(
    suites.map((file) => join(srcDir, file)),
    moduleOptions,
  );
  for (const file of suites) {
    const source = moduleProgram.getSourceFile(join(srcDir, file));
    if (source === undefined) throw new Error(`${file} is not part of the program`);
    hashes[file] = hash(emitText(moduleProgram, source, false));
  }
  return hashes;
}

export function readSurface(path: string = SURFACE_PATH): Surface {
  return boundaryCast<Surface>(JSON.parse(readFileSync(path, "utf8")), "json");
}

export function writeSurface(surface: Surface, path: string = SURFACE_PATH): void {
  const entries: Record<string, SurfaceEntry> = {};
  for (const key of Object.keys(surface.entries).sort())
    entries[key] = boundaryCast<SurfaceEntry>(surface.entries[key], "json");
  writeFileSync(path, `${JSON.stringify({ typescript: surface.typescript, entries }, null, 2)}\n`);
}

export interface SurfaceProblem {
  file: string;
  message: string;
}

const FREEZE = "run pnpm contracts:freeze";

/**
 * Where a recorded surface and the current hashes disagree, with the way out for each case. `toolchain` is the
 * installed TypeScript version: when it differs from the recorded one, the problems also name the rehash for a new compiler.
 */
export function compareSurface(
  recorded: Surface,
  current: Record<string, string>,
  toolchain: string,
): SurfaceProblem[] {
  const problems: SurfaceProblem[] = [];
  for (const file of Object.keys(current).sort()) {
    const entry = recorded.entries[file];
    if (entry === undefined) {
      problems.push({ file, message: `${file} is not in surface.json: ${FREEZE} to track it` });
    } else if (entry.hash !== current[file]) {
      problems.push({ file, message: changedMessage(file, entry) });
    }
  }
  for (const file of Object.keys(recorded.entries).sort()) {
    const entry = recorded.entries[file];
    if (entry === undefined || entry.hash === null || file in current) continue;
    const since =
      entry.addedIn === UNRELEASED
        ? "it was added after the last release, so "
        : `it is frozen since ${entry.addedIn}; removing it needs a major, and `;
    problems.push({ file, message: `${file} no longer exists, but ${since}${FREEZE} to record the removal` });
  }
  if (problems.length > 0 && recorded.typescript !== toolchain) {
    problems.push({
      file: "surface.json",
      message: `the hashes were recorded with TypeScript ${recorded.typescript} and ${toolchain} is installed, which can print the same declarations differently; if no contract file changed, ${FREEZE} --toolchain rehashes every entry without changing a marker`,
    });
  }
  return problems;
}

function changedMessage(file: string, entry: SurfaceEntry): string {
  if (entry.addedIn === UNRELEASED)
    return `${file} changed since it was recorded; it is not released yet, so ${FREEZE} to record the new hash`;
  if (isSuite(file)) {
    if (entry.changedIn === UNRELEASED)
      return `${file} changed again after it was recorded as changed; ${FREEZE} to record the new hash`;
    return `${file} changed: a contract's shared suite is its meaning in executable form (frozen since ${entry.addedIn}), and a suite tightens it only in a major release (docs/contracts.md); ${FREEZE} to record it as a change of meaning (it then needs a ### Breaking entry under ## Unreleased naming the contract), or ${FREEZE} --unchanged "<why the meaning is the same>" for a restructuring that asserts the same`;
  }
  return `${file} changed: it is frozen since ${entry.addedIn} and a frozen contract never changes in place, not even in a major release (docs/contracts.md); a different shape is a new contract file next to the old one (name@N+1), and a request to change a frozen contract goes to the owner, not into the file`;
}

export interface FreezeOptions {
  /** Version recorded as `addedIn` when no surface exists yet. */
  initialVersion: string;
  /** The installed TypeScript version. */
  toolchain: string;
  /** The reason a changed shared suite keeps its meaning. */
  unchanged?: string;
}

export interface FreezeResult {
  surface: Surface;
  notes: string[];
}

/**
 * Records the current hashes. A file new to the surface is added in `Unreleased`; a file that is still `Unreleased` is
 * rehashed freely; a changed shared suite or a gone released file is marked `changedIn` `Unreleased`, except for a
 * changed suite given a reason in `unchanged`. A changed released declaration file is refused: a frozen contract never
 * changes in place. Throws while the recorded compiler version differs from the installed one.
 */
export function applyFreeze(
  recorded: Surface | null,
  current: Record<string, string>,
  options: FreezeOptions,
): FreezeResult {
  if (recorded !== null && recorded.typescript !== options.toolchain) {
    throw new Error(
      `surface.json was recorded with TypeScript ${recorded.typescript} and ${options.toolchain} is installed: run pnpm contracts:freeze --toolchain first, on its own`,
    );
  }
  const entries: Record<string, SurfaceEntry> = {};
  const notes: string[] = [];
  const refused: string[] = [];
  let reasonUsed = false;
  for (const file of Object.keys(current).sort()) {
    const hash = current[file] ?? null;
    const entry = recorded?.entries[file];
    if (entry === undefined) {
      entries[file] = { hash, addedIn: recorded === null ? options.initialVersion : UNRELEASED };
      if (recorded !== null) notes.push(`${file}: added`);
    } else if (entry.hash === hash) {
      entries[file] = { ...entry };
    } else if (entry.addedIn === UNRELEASED) {
      entries[file] = { ...entry, hash };
      notes.push(`${file}: rehashed (not released yet)`);
    } else if (!isSuite(file)) {
      refused.push(
        `${file} is frozen since ${entry.addedIn} and a frozen contract never changes in place, not even in a major release: restore the file; a different shape is a new contract file next to the old one, and the change goes to the owner`,
      );
    } else if (options.unchanged !== undefined && entry.changedIn !== UNRELEASED) {
      entries[file] = { ...entry, hash, unchangedMeaning: options.unchanged };
      reasonUsed = true;
      notes.push(`${file}: changed, recorded as keeping its meaning`);
    } else {
      entries[file] = { hash, addedIn: entry.addedIn, changedIn: UNRELEASED };
      notes.push(`${file}: changed, needs a ### Breaking entry under ## Unreleased`);
    }
  }
  for (const file of Object.keys(recorded?.entries ?? {}).sort()) {
    const entry = recorded?.entries[file];
    if (entry === undefined || file in current) continue;
    if (entry.addedIn === UNRELEASED || entry.hash === null) {
      if (entry.hash === null) entries[file] = { ...entry };
      continue;
    }
    entries[file] = { hash: null, addedIn: entry.addedIn, changedIn: UNRELEASED };
    notes.push(`${file}: removed, needs a ### Breaking entry under ## Unreleased`);
  }
  if (refused.length > 0) throw new Error(refused.join("\n"));
  if (options.unchanged !== undefined && !reasonUsed)
    throw new Error("--unchanged names a reason, but no released shared suite changed");
  return { surface: { typescript: options.toolchain, entries }, notes };
}

/**
 * Rehashes every entry after a TypeScript update, leaving every marker as it is. Allowed only while the recorded
 * compiler version differs from the installed one, and only for the files already recorded.
 */
export function applyToolchain(recorded: Surface, current: Record<string, string>, toolchain: string): Surface {
  if (recorded.typescript === toolchain)
    throw new Error(
      `surface.json was recorded with the installed TypeScript ${toolchain}; --toolchain applies only after a TypeScript update`,
    );
  const live = Object.keys(recorded.entries)
    .filter((file) => recorded.entries[file]?.hash !== null)
    .sort();
  const files = Object.keys(current).sort();
  if (live.join("\n") !== files.join("\n"))
    throw new Error(
      `the files differ from surface.json (${live
        .filter((f) => !files.includes(f))
        .concat(files.filter((f) => !live.includes(f)))
        .join(", ")}): record them with pnpm contracts:freeze, after the toolchain rehash`,
    );
  const entries: Record<string, SurfaceEntry> = {};
  for (const [file, entry] of Object.entries(recorded.entries))
    entries[file] = entry.hash === null ? { ...entry } : { ...entry, hash: current[file] ?? entry.hash };
  return { typescript: toolchain, entries };
}

/** Replaces every `Unreleased` marker with the released version and drops the reasons given for suites that kept their meaning. */
export function releaseSurface(recorded: Surface, version: string): Surface {
  const entries: Record<string, SurfaceEntry> = {};
  for (const [file, entry] of Object.entries(recorded.entries)) {
    const released: SurfaceEntry = {
      hash: entry.hash,
      addedIn: entry.addedIn === UNRELEASED ? version : entry.addedIn,
    };
    if (entry.changedIn !== undefined) released.changedIn = entry.changedIn === UNRELEASED ? version : entry.changedIn;
    entries[file] = released;
  }
  return { typescript: recorded.typescript, entries };
}

export function unreleasedMarkers(surface: Surface): string[] {
  return Object.entries(surface.entries)
    .filter(([, entry]) => entry.addedIn === UNRELEASED || entry.changedIn === UNRELEASED)
    .map(([file]) => file);
}

/** The files whose recorded change or removal is part of the next release. */
export function breakingFiles(surface: Surface): string[] {
  return Object.entries(surface.entries)
    .filter(([, entry]) => entry.changedIn === UNRELEASED)
    .map(([file]) => file);
}

export function unreleasedSection(changelog: string): string {
  const match = /^## Unreleased[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(changelog);
  return match?.[1] ?? "";
}

/** The text under `### Breaking` in a changelog section, or null when there is none or it is empty. */
export function breakingEntries(section: string): string | null {
  const match = /^### Breaking[^\n]*\n([\s\S]*?)(?=^### |^## |(?![\s\S]))/m.exec(section);
  const text = match?.[1]?.trim() ?? "";
  return text === "" ? null : text;
}

function contractStem(file: string): string {
  return file.replace(/\.contract\.test\.ts$/, "").replace(/\.ts$/, "");
}

function names(text: string, file: string): boolean {
  const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const contract = new RegExp(`(?<![\\w.-])${escape(contractStem(file))}@\\d+(?![\\w.-])`);
  return contract.test(text) || text.includes(`\`${file}\``);
}

/** What a surface and the changelog's `## Unreleased` section must agree on before a release. */
export function changelogProblems(surface: Surface, changelog: string): string[] {
  const section = unreleasedSection(changelog);
  const problems: string[] = [];
  const breaking = breakingFiles(surface);
  const entries = breakingEntries(section);
  if (breaking.length > 0 && entries === null) {
    problems.push(
      `surface.json records a change to ${breaking.join(", ")}, so ## Unreleased in CHANGELOG.md needs a ### Breaking entry`,
    );
  } else if (entries !== null) {
    const unnamed = breaking.filter((file) => !names(entries, file));
    if (unnamed.length > 0)
      problems.push(
        `the ### Breaking entries under ## Unreleased do not name ${unnamed.map((file) => contractStem(file)).join(", ")}, which surface.json records as changed or removed`,
      );
  }
  const markers = unreleasedMarkers(surface);
  if (markers.length > 0 && section.trim() === "") {
    problems.push(
      `surface.json still marks ${markers.join(", ")} as Unreleased while ## Unreleased in CHANGELOG.md is empty; run pnpm contracts:freeze --release after the version bump`,
    );
  }
  return problems;
}
