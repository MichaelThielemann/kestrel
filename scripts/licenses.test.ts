import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { licenseProblem, licenseProblems } from "./licenses.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writePackage(dir: string, manifest: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
}

function tree(published: Record<string, unknown>, installed: Record<string, Record<string, unknown>>): string {
  const root = tempDir("licenses-");
  temporary.push(root);
  writePackage(root, { name: "app", version: "1.0.0", private: true });
  writeFileSync(
    join(root, "pnpm-workspace.yaml"),
    "packages:\n  - packages/*\n  - 'tools/*' # comment\n\nminimumReleaseAge: 1\n",
  );
  writePackage(join(root, "packages", "lib"), { name: "lib", version: "1.0.0", ...published });
  for (const [name, manifest] of Object.entries(installed)) {
    writePackage(join(root, "node_modules", name), { name, version: "2.0.0", ...manifest });
  }
  return root;
}

describe("production dependency licenses", () => {
  it("lets only allowed licenses into the published packages of this repository", () => {
    expect(licenseProblems(repoRoot)).toEqual([]);
  });

  it("names the package, version, license and path of a copyleft dependency and of one without a license", () => {
    const root = tree(
      { dependencies: { gpl: "^2", bare: "^2", fine: "^2" } },
      { gpl: { license: "GPL-3.0" }, bare: {}, fine: { license: "MIT" } },
    );
    expect(licenseProblems(root)).toEqual([
      'gpl@2.0.0 has the license "GPL-3.0", which is not on the allowlist (via lib > gpl@2.0.0)',
      "bare@2.0.0 declares no license (via lib > bare@2.0.0)",
    ]);
  });

  it("follows transitive dependencies and reports the way to them", () => {
    const root = tree(
      { dependencies: { outer: "^2" } },
      { outer: { license: "MIT", dependencies: { inner: "^2" } }, inner: { license: "AGPL-3.0" } },
    );
    expect(licenseProblems(root)).toEqual([
      'inner@2.0.0 has the license "AGPL-3.0", which is not on the allowlist (via lib > outer@2.0.0 > inner@2.0.0)',
    ]);
  });

  it("skips an optional dependency that is not installed but fails a required one", () => {
    const optional = tree({ optionalDependencies: { "native-darwin": "^2" } }, {});
    expect(licenseProblems(optional)).toEqual([]);
    const required = tree({ dependencies: { missing: "^2" } }, {});
    expect(licenseProblems(required)).toEqual(["missing is not installed (via lib)"]);
  });

  it("reports a deprecated licenses array with its own message", () => {
    const root = tree({ dependencies: { old: "^2" } }, { old: { licenses: [{ type: "MIT" }] } });
    expect(licenseProblems(root)).toEqual([
      'old@2.0.0 uses the deprecated "licenses" array instead of "license" (via lib > old@2.0.0)',
    ]);
  });

  it("gives an aliased package no exception that belongs to the name it is installed under", () => {
    const root = tree(
      { dependencies: { dompurify: "npm:other@2" } },
      { dompurify: { name: "other", license: "(MPL-2.0 OR Apache-2.0)" } },
    );
    expect(licenseProblems(root)).toHaveLength(1);
  });

  it("checks published packages in every folder the workspace file lists", () => {
    const root = tree({}, { gpl: { license: "GPL-3.0" } });
    writePackage(join(root, "tools", "cli"), { name: "cli", version: "1.0.0", dependencies: { gpl: "^2" } });
    expect(licenseProblems(root)).toEqual([
      'gpl@2.0.0 has the license "GPL-3.0", which is not on the allowlist (via cli > gpl@2.0.0)',
    ]);
  });

  it("ignores the dependencies of private packages", () => {
    const root = tree({}, { gpl: { license: "GPL-3.0" } });
    writePackage(root, { name: "app", version: "1.0.0", private: true, dependencies: { gpl: "^2" } });
    expect(licenseProblems(root)).toEqual([]);
  });
});

describe("licenseProblem", () => {
  it.each(["MIT", "ISC", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "BlueOak-1.0.0"])(
    "allows %s",
    (license) => {
      expect(licenseProblem("any", license)).toBeNull();
    },
  );

  it.each(["(BSD-2-Clause AND MIT)", "MIT AND ISC"])("allows the conjunction %s of allowed licenses", (license) => {
    expect(licenseProblem("any", license)).toBeNull();
  });

  it.each([
    "GPL-3.0",
    "AGPL-3.0-only",
    "LGPL-3.0-or-later",
    "MPL-2.0",
    "(MIT OR GPL-3.0)",
    "(MIT AND GPL-3.0)",
    "(MIT AND (ISC OR GPL-3.0))",
    "UNLICENSED",
    "SEE LICENSE IN LICENSE",
  ])("rejects %s", (license) => {
    expect(licenseProblem("any", license)).not.toBeNull();
  });

  it("rejects an absent or blank license", () => {
    expect(licenseProblem("any", undefined)).not.toBeNull();
    expect(licenseProblem("any", " ")).not.toBeNull();
  });

  it("allows the dual license of dompurify for that package only", () => {
    expect(licenseProblem("dompurify", "(MPL-2.0 OR Apache-2.0)")).toBeNull();
    expect(licenseProblem("other", "(MPL-2.0 OR Apache-2.0)")).not.toBeNull();
    expect(licenseProblem("dompurify", "(MPL-2.0 OR GPL-3.0)")).not.toBeNull();
  });

  it("allows LGPL-3.0-or-later in the sharp binary namespace on every platform, combined only with allowed licenses", () => {
    expect(licenseProblem("@img/sharp-libvips-linux-x64", "LGPL-3.0-or-later")).toBeNull();
    expect(licenseProblem("@img/sharp-libvips-linuxmusl-arm64", "LGPL-3.0-or-later")).toBeNull();
    expect(licenseProblem("@img/sharp-win32-x64", "Apache-2.0 AND LGPL-3.0-or-later")).toBeNull();
    expect(licenseProblem("@img/sharp-wasm32", "(Apache-2.0 AND LGPL-3.0-or-later AND MIT)")).toBeNull();
    expect(licenseProblem("@img/sharp-win32-x64", "Apache-2.0 AND GPL-3.0")).not.toBeNull();
    expect(licenseProblem("@img/sharp-win32-x64", "Apache-2.0 OR LGPL-3.0-or-later")).not.toBeNull();
    expect(licenseProblem("some-other-binary", "LGPL-3.0-or-later")).not.toBeNull();
  });
});
