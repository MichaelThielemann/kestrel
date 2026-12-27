import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, it, expect } from "vitest";
import type { ModuleDefinition } from "../packages/core/src/defineModule.ts";
import { ADMITTED_PACKAGES } from "./admittedPackages.ts";
import { changelogProblems, readSurface, type Surface } from "./contractSurface.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function buildablePackages(): string[] {
  return readdirSync(join(root, "packages"))
    .filter((name) => statSync(join(root, "packages", name)).isDirectory())
    .filter((name) => {
      try {
        statSync(join(root, "packages", name, "tsconfig.json"));
        return true;
      } catch {
        return false;
      }
    })
    .sort();
}

describe("tsconfig.build.json", () => {
  it("references every package that has a tsconfig, so pnpm build emits a dist for all of them", () => {
    const config = JSON.parse(readFileSync(join(root, "tsconfig.build.json"), "utf-8")) as {
      references: { path: string }[];
    };
    const referenced = config.references.map((r) => r.path.replace("./packages/", "")).sort();
    expect(referenced).toEqual(buildablePackages());
  });
});

describe("core VERSION", () => {
  it("equals the core package.json version, so a bundled core reports the released number", async () => {
    const { VERSION } = await import("../packages/core/src/version.ts");
    const pkg = JSON.parse(readFileSync(join(root, "packages", "core", "package.json"), "utf-8")) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });
});

function modulePackages(): string[] {
  return readdirSync(join(root, "packages"))
    .filter((name) => existsSync(join(root, "packages", name, "module.ts")))
    .sort();
}

describe("config secrets", () => {
  it("every package marks a credential-looking config variable in its schema, so the manifest shows no value for it", async () => {
    const { describeConfig } = await import("../packages/core/src/zodSchema.ts");
    const { canHoldSecret, isSecretName } = await import("../packages/core/src/configValue.ts");
    const unmarked: string[] = [];
    for (const name of modulePackages()) {
      const mod = (await import(pathToFileURL(join(root, "packages", name, "module.ts")).href)) as {
        default: ModuleDefinition;
      };
      for (const variable of describeConfig(mod.default.configSchema, undefined).variables) {
        const key = variable.path.split(".").at(-1) ?? variable.path;
        if (isSecretName(key) && canHoldSecret(variable.type) && !variable.secret)
          unmarked.push(`${name}: ${variable.path}`);
      }
    }
    expect(unmarked).toEqual([]);
  });
});

interface BinManifest {
  name: string;
  version: string;
  bin?: Record<string, string> | string;
  publishConfig?: { bin?: Record<string, string> | string };
}

function manifests(): { dir: string; pkg: BinManifest }[] {
  return readdirSync(join(root, "packages"))
    .filter((name) => existsSync(join(root, "packages", name, "package.json")))
    .map((name) => ({
      dir: name,
      pkg: JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf-8")) as BinManifest,
    }));
}

describe("package admission", () => {
  it("lists every directory under packages/ that holds a package.json and no other, sorted", () => {
    const present = manifests()
      .map(({ dir }) => dir)
      .sort();
    const added = present.filter((dir) => !ADMITTED_PACKAGES.includes(dir));
    const gone = ADMITTED_PACKAGES.filter((dir) => !present.includes(dir));
    expect(
      { added, gone },
      "A new package needs a realistic second implementation of the same contract or a heavy dependency to encapsulate (README, Conventions, rule 6); otherwise add a step set to an existing module. When it is admitted, add its directory to scripts/admittedPackages.ts, reference it in tsconfig.build.json, run pnpm docs:generate, and follow RELEASING.md for the 0.0.0 placeholder and the trusted publisher.",
    ).toEqual({ added: [], gone: [] });
    expect([...ADMITTED_PACKAGES]).toEqual([...ADMITTED_PACKAGES].sort());
  });
});

describe("bins", () => {
  it("only the CLI package ships bins: kestrel-cli first, then kestrel, as two distinct files in bin and publishConfig.bin", () => {
    const withBins = manifests().filter(({ pkg }) => pkg.bin !== undefined || pkg.publishConfig?.bin !== undefined);
    expect(withBins.map(({ pkg }) => pkg.name)).toEqual(["@michaelthielemann/kestrel-cli"]);
    const cli = withBins[0]!.pkg;
    for (const bin of [cli.bin, cli.publishConfig?.bin]) {
      expect(typeof bin).toBe("object");
      const entries = Object.entries(bin as Record<string, string>);
      expect(entries.map(([name]) => name)).toEqual(["kestrel-cli", "kestrel"]);
      expect(new Set(entries.map(([, file]) => file)).size).toBe(2);
    }
    const source = readFileSync(
      join(root, "packages", "cli", (cli.bin as Record<string, string>)["kestrel-cli"]!),
      "utf-8",
    );
    expect(source.trim().split("\n")).toEqual([
      "#!/usr/bin/env -S node --disable-warning=ExperimentalWarning",
      'import "./cli.ts";',
    ]);
  });

  it("the CLI package has core's version, so kestrel --version names the kestrel release", () => {
    const byName = new Map(manifests().map(({ pkg }) => [pkg.name, pkg.version]));
    expect(byName.get("@michaelthielemann/kestrel-cli")).toBe(byName.get("@michaelthielemann/kestrel"));
  });
});

describe("the frozen contract surface and the changelog", () => {
  const released: Surface = { typescript: "5.9.3", entries: { "store.ts": { hash: "a", addedIn: "6.0.1" } } };
  const withEntries = (extra: Surface["entries"]): Surface => ({
    ...released,
    entries: { ...released.entries, ...extra },
  });
  const section = (body: string): string =>
    `# Changelog\n\n## Unreleased\n\n${body}\n## 6.0.1 – 2026-11-18\n\n### Fixed\n\n- something\n`;

  it("lists a recorded change of a released contract file under ### Breaking in ## Unreleased", () => {
    const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf-8");
    expect(changelogProblems(readSurface(), changelog)).toEqual([]);
  });

  it("accepts a new contract file without a ### Breaking entry", () => {
    const added = withEntries({ "media.ts": { hash: "m", addedIn: "Unreleased" } });
    expect(changelogProblems(added, section("### Added\n\n- `media@1`\n"))).toEqual([]);
  });

  it("refuses a recorded change to a released entry without a ### Breaking entry and accepts it with one naming the contract", () => {
    const changed = withEntries({ "store.contract.test.ts": { hash: "z", addedIn: "6.0.1", changedIn: "Unreleased" } });
    expect(changelogProblems(changed, section("### Fixed\n\n- something\n"))).toEqual([
      expect.stringMatching(/needs a ### Breaking entry/),
    ]);
    expect(changelogProblems(changed, section("### Breaking\n\n- `store@1`'s suite also asserts the order\n"))).toEqual(
      [],
    );
    expect(changelogProblems(changed, section("### Breaking\n\n### Fixed\n\n- something\n"))).toHaveLength(1);
  });

  it("refuses a ### Breaking entry that does not name the changed contract", () => {
    const changed = withEntries({ "store.contract.test.ts": { hash: "z", addedIn: "6.0.1", changedIn: "Unreleased" } });
    expect(changelogProblems(changed, section("### Breaking\n\n- `media@2` replaces `media@1`\n"))).toEqual([
      expect.stringMatching(/do not name store/),
    ]);
    expect(changelogProblems(changed, section("### Breaking\n\n- the storehouse is gone\n"))).toHaveLength(1);
  });

  it("does not take a neighbouring contract, a file name without backticks or a plain word for the changed one", () => {
    const changed = withEntries({ "authn.ts": { hash: null, addedIn: "6.0.1", changedIn: "Unreleased" } });
    expect(changelogProblems(changed, section("### Breaking\n\n- `authn.steps@1` drops a step\n"))).toEqual([
      expect.stringMatching(/do not name authn/),
    ]);
    expect(
      changelogProblems(changed, section("### Breaking\n\n- authn is gone, as the authn contract said\n")),
    ).toHaveLength(1);
    expect(changelogProblems(changed, section("### Breaking\n\n- `authn@1` is removed\n"))).toEqual([]);
    expect(changelogProblems(changed, section("### Breaking\n\n- `authn.ts` is removed\n"))).toEqual([]);
  });

  it("refuses an Unreleased marker while ## Unreleased is empty", () => {
    const added = withEntries({ "media.ts": { hash: "m", addedIn: "Unreleased" } });
    expect(changelogProblems(added, section(""))).toEqual([expect.stringMatching(/pnpm contracts:freeze --release/)]);
    expect(changelogProblems(released, section(""))).toEqual([]);
  });
});
