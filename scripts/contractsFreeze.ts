#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyFreeze,
  applyToolchain,
  computeHashes,
  CONTRACTS_DIR,
  contractCompilerOptions,
  readSurface,
  releaseSurface,
  SURFACE_PATH,
  TOOLCHAIN,
  writeSurface,
} from "./contractSurface.ts";

function coreVersion(): string {
  const pkg = JSON.parse(readFileSync(join(CONTRACTS_DIR, "..", "core", "package.json"), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

function currentHashes(): Record<string, string> {
  return computeHashes(join(CONTRACTS_DIR, "src"), contractCompilerOptions(CONTRACTS_DIR));
}

function main(argv: string[]): number {
  const release = argv.includes("--release");
  const toolchain = argv.includes("--toolchain");
  const reasonAt = argv.indexOf("--unchanged");
  const unchanged = reasonAt === -1 ? undefined : argv[reasonAt + 1];
  if (reasonAt !== -1 && (unchanged === undefined || unchanged.trim() === "" || unchanged.startsWith("--"))) {
    console.error(
      '--unchanged needs the reason the meaning of the suite is the same: pnpm contracts:freeze --unchanged "<reason>"',
    );
    return 2;
  }
  if ((release || toolchain) && argv.length > 1) {
    console.error(`${release ? "--release" : "--toolchain"} takes no other option`);
    return 2;
  }
  try {
    if (release) {
      writeSurface(releaseSurface(readSurface(), coreVersion()));
      console.log(`surface.json: every Unreleased marker is now ${coreVersion()}`);
    } else if (toolchain) {
      writeSurface(applyToolchain(readSurface(), currentHashes(), TOOLCHAIN));
      console.log(`surface.json: every hash is rehashed with TypeScript ${TOOLCHAIN}, markers unchanged`);
    } else {
      const recorded = existsSync(SURFACE_PATH) ? readSurface() : null;
      const { surface, notes } = applyFreeze(recorded, currentHashes(), {
        initialVersion: coreVersion(),
        toolchain: TOOLCHAIN,
        ...(unchanged === undefined ? {} : { unchanged }),
      });
      writeSurface(surface);
      console.log(
        recorded === null
          ? `surface.json written for ${Object.keys(surface.entries).length} files`
          : notes.length === 0
            ? "surface.json is up to date"
            : notes.join("\n"),
      );
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

process.exit(main(process.argv.slice(2)));
