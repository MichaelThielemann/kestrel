import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Manifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { mixedVersionProblems } from "../src/mixedVersions.ts";
import { removeDir, tempDir } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function manifestOf(core: string, modules: Array<{ use: string; version: string | null }>): Manifest {
  return boundaryCast<Manifest>({ core: { version: core }, modules }, "json");
}

function installAt(dir: string, name: string, version: string): void {
  const pkgDir = join(dir, "node_modules", name);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name, version, type: "module", exports: { ".": "./index.js" } }),
  );
  writeFileSync(join(pkgDir, "index.js"), "export default {};\n");
}

describe("mixedVersionProblems", () => {
  const images = "@michaelthielemann/kestrel-images-default";

  it("reports a backend module whose version differs from the core's, naming the package and both versions", () => {
    const problems = mixedVersionProblems({
      root: "/nowhere",
      manifest: manifestOf("6.0.2", [{ use: images, version: "6.0.1" }]),
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      code: "mixed-versions",
      severity: "warning",
      owner: "kestrel",
      module: images,
    });
    expect(problems[0]?.reason).toContain(`${images} 6.0.1`);
    expect(problems[0]?.reason).toContain("@michaelthielemann/kestrel 6.0.2");
  });

  it("reports a package once, however many module entries name it, also through a subpath", () => {
    const manifest = manifestOf("6.0.2", [
      { use: images, version: "6.0.1" },
      { use: `${images}/module`, version: "6.0.1" },
    ]);
    expect(mixedVersionProblems({ root: "/nowhere", manifest })).toHaveLength(1);
  });

  it("is quiet for equal versions, a missing manifest, a path module, a package outside the backend list and a version it cannot find", () => {
    expect(
      mixedVersionProblems({ root: "/nowhere", manifest: manifestOf("6.0.1", [{ use: images, version: "6.0.1" }]) }),
    ).toEqual([]);
    expect(mixedVersionProblems({ root: "/nowhere" })).toEqual([]);
    const manifest = manifestOf("6.0.1", [
      { use: "./modules/local.ts", version: null },
      { use: "@michaelthielemann/kestrel-renderer-nuxt", version: "3.0.1" },
      { use: images, version: null },
    ]);
    expect(mixedVersionProblems({ root: "/nowhere", hostPackage: "not-installed", manifest })).toEqual([]);
  });

  it("looks a module without a manifest version up below the host package", () => {
    const root = tempDir("mixed-host");
    dirs.push(root);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "app", dependencies: { "example-host": "1.0.0" } }),
    );
    installAt(root, "example-host", "1.0.0");
    installAt(join(root, "node_modules", "example-host"), images, "6.0.1");
    const problems = mixedVersionProblems({
      root,
      hostPackage: "example-host",
      manifest: manifestOf("6.0.2", [{ use: images, version: null }]),
    });
    expect(problems.map((p) => p.module)).toEqual([images]);
    expect(problems[0]?.reason).toContain(`${images} 6.0.1`);
  });

  it("prefers the copy below the host package over the version the manifest names, and falls back to the manifest when the host has none", () => {
    const root = tempDir("mixed-host-first");
    dirs.push(root);
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "app", dependencies: { "example-host": "1.0.0" } }),
    );
    installAt(root, "example-host", "1.0.0");
    installAt(join(root, "node_modules", "example-host"), images, "6.0.1");
    const nested = mixedVersionProblems({
      root,
      hostPackage: "example-host",
      manifest: manifestOf("6.0.2", [{ use: images, version: "6.0.2" }]),
    });
    expect(nested.map((p) => p.module)).toEqual([images]);
    expect(nested[0]?.reason).toContain(`${images} 6.0.1`);
    const other = "@michaelthielemann/kestrel-media-default";
    const fallback = mixedVersionProblems({
      root,
      hostPackage: "example-host",
      manifest: manifestOf("6.0.2", [{ use: other, version: "6.0.1" }]),
    });
    expect(fallback[0]?.reason).toContain(`${other} 6.0.1`);
  });
});
