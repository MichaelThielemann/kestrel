import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkApiSurface, flatten, lastTag } from "./apiSurfaceDiff.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const IDENTITY = {
  GIT_AUTHOR_NAME: "tester",
  GIT_AUTHOR_EMAIL: "tester@example.invalid",
  GIT_COMMITTER_NAME: "tester",
  GIT_COMMITTER_EMAIL: "tester@example.invalid",
};

function git(repo: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "ignore", env: { ...process.env, ...IDENTITY } });
}

function write(repo: string, path: string, content: string | object): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
}

const CONTRACT = "export interface Store {\n  get(key: string): Promise<string | null>;\n}\n";

interface Setup {
  version?: string;
  exports?: Record<string, string>;
  publishExports?: Record<string, unknown>;
  manifest?: object;
  openapi?: object;
  contract?: string;
  typescript?: string;
  changelog?: string;
}

function files(repo: string, setup: Setup): void {
  write(repo, "packages/core/package.json", {
    name: "core",
    version: setup.version ?? "1.0.0",
    exports: setup.exports ?? { ".": "./src/index.ts", "./cast": "./src/cast.ts" },
    publishConfig: { exports: setup.publishExports ?? { ".": { default: "./dist/index.js" } } },
  });
  write(repo, "packages/contracts/package.json", {
    name: "contracts",
    version: setup.version ?? "1.0.0",
    exports: { "./store": "./src/store.ts" },
  });
  write(repo, "packages/contracts/src/store.ts", setup.contract ?? CONTRACT);
  write(repo, "packages/contracts/src/store.test.ts", "export const unit = 1;\n");
  write(repo, "packages/contracts/surface.json", { typescript: setup.typescript ?? "5.9.2", entries: {} });
  write(
    repo,
    "examples/minimal/manifest.json",
    setup.manifest ?? {
      core: { version: "1.0.0" },
      modules: [{ name: "store/memory", version: "1.0.0", provides: ["store@1"] }],
    },
  );
  write(
    repo,
    "examples/minimal/openapi.json",
    setup.openapi ?? {
      openapi: "3.1.0",
      paths: { "/notes": { get: { operationId: "listNotes", summary: "List notes" } } },
    },
  );
  write(
    repo,
    "CHANGELOG.md",
    setup.changelog ?? "# Changelog\n\n## Unreleased\n\n- nothing yet\n\n## 1.0.0\n\n- first\n",
  );
}

function tagged(first: Setup = {}): string {
  const repo = tempDir("kestrel-api-surface-");
  dirs.push(repo);
  git(repo, "init", "-q");
  files(repo, first);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "release");
  git(repo, "tag", "v1.0.0");
  write(repo, "work.txt", "work after the release\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "work");
  return repo;
}

describe("flatten", () => {
  it("keys named array items by name and treats other arrays as sets, leaving out listed text", () => {
    const flat = flatten(
      { modules: [{ name: "a", version: "1", note: "x" }, { name: "b" }], list: ["z", "y"], summary: "text", n: 1 },
      (_path, key) => key === "summary" || key === "note",
    );
    expect([...flat.keys()].sort()).toEqual([
      'list[]="y"',
      'list[]="z"',
      "modules[a].name",
      "modules[a].version",
      "modules[b].name",
      "n",
    ]);
  });
});

describe("the last tag", () => {
  it("is the newest release tag reachable from HEAD, and absent without one", () => {
    const repo = tagged();
    expect(lastTag(repo)).toBe("v1.0.0");
    write(repo, "more.txt", "x");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "more");
    git(repo, "tag", "v1.1.0");
    git(repo, "tag", "not-a-release");
    write(repo, "again.txt", "x");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "again");
    expect(lastTag(repo)).toBe("v1.1.0");
    const bare = tempDir("kestrel-api-surface-");
    dirs.push(bare);
    git(bare, "init", "-q");
    write(bare, "a.txt", "x");
    git(bare, "add", "-A");
    git(bare, "commit", "-q", "-m", "first");
    expect(lastTag(bare)).toBeNull();
  });

  it("skips a tag that points at HEAD and falls back to the release before it", () => {
    const repo = tagged();
    git(repo, "tag", "v1.1.0");
    expect(lastTag(repo)).toBe("v1.0.0");
  });

  it("is absent when the only tag points at HEAD", () => {
    const repo = tagged();
    git(repo, "tag", "-d", "v1.0.0");
    git(repo, "tag", "v1.0.0", "HEAD");
    expect(lastTag(repo)).toBeNull();
  });

  it("throws outside a git repository", () => {
    const plain = tempDir("kestrel-api-surface-");
    dirs.push(plain);
    expect(() => lastTag(plain)).toThrow(/git rev-parse --git-dir failed/);
  });
});

describe("a repository without a release tag", () => {
  function untagged(): string {
    const bare = tempDir("kestrel-api-surface-");
    dirs.push(bare);
    git(bare, "init", "-q");
    files(bare, {});
    git(bare, "add", "-A");
    git(bare, "commit", "-q", "-m", "first");
    return bare;
  }

  it("fails the check and names the flag that allows it", () => {
    expect(checkApiSurface(untagged())).toMatchObject({
      tag: null,
      accepted: null,
      errors: [expect.stringContaining("--allow-no-tag")],
      notices: [],
    });
  });

  it("passes with a note when the flag allows it", () => {
    expect(checkApiSurface(untagged(), { allowNoTag: true })).toMatchObject({
      tag: null,
      errors: [],
      notices: [expect.stringContaining("no release tag is reachable")],
    });
  });

  it("fails the same way before the first commit", () => {
    const empty = tempDir("kestrel-api-surface-");
    dirs.push(empty);
    git(empty, "init", "-q");
    expect(checkApiSurface(empty).errors).toHaveLength(1);
    expect(checkApiSurface(empty, { allowNoTag: true }).errors).toEqual([]);
  });
});

describe("the check on the release commit", () => {
  function release(version: string, setup: Setup): string {
    const repo = tagged();
    files(repo, { ...setup, version });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "release");
    git(repo, "tag", `v${version}`);
    return repo;
  }

  it("compares with the release before the tag on HEAD, so a removed export is still found", () => {
    const report = checkApiSurface(release("1.1.0", { exports: { ".": "./src/index.ts" } }));
    expect(report.tag).toBe("v1.0.0");
    expect(report.errors[0]).toContain("package export maps: removed core exports../cast since v1.0.0");
  });

  it("does not take a Breaking entry for a minor version that was already bumped", () => {
    const changelog =
      "# Changelog\n\n## Unreleased\n\n### Breaking\n\n- `core`: `./cast` is gone.\n\n## 1.0.0\n\n- first\n";
    const repo = release("1.1.0", { exports: { ".": "./src/index.ts" }, changelog });
    const report = checkApiSurface(repo);
    expect(report.accepted).toBeNull();
    expect(report.errors.at(-1)).toContain("needs a higher major version");
  });

  it("accepts the incompatible changes with a higher major version", () => {
    expect(checkApiSurface(release("2.0.0", { exports: { ".": "./src/index.ts" } }))).toMatchObject({
      tag: "v1.0.0",
      errors: [],
      accepted: "the major version of packages/core is 2, the tag v1.0.0 has 1",
    });
  });

  it("passes when nothing incompatible changed", () => {
    expect(checkApiSurface(release("1.0.1", {}))).toMatchObject({ errors: [], incompatible: [], accepted: null });
  });
});

describe("a git failure", () => {
  it("throws outside a git repository instead of reporting everything as added", () => {
    const plain = tempDir("kestrel-api-surface-");
    dirs.push(plain);
    expect(() => checkApiSurface(plain, { allowNoTag: true })).toThrow(/git/);
  });

  it("throws when a tree of the tag cannot be read", () => {
    const repo = tagged();
    rmSync(join(repo, ".git", "objects"), { recursive: true, force: true });
    expect(() => checkApiSurface(repo)).toThrow(/git/);
  });
});

describe("the api:check script", () => {
  const script = join(import.meta.dirname, "apiSurfaceCheck.ts");
  function exec(...args: string[]): { status: number | null; stdout: string; stderr: string } {
    return spawnSync("node", ["--disable-warning=ExperimentalWarning", script, ...args], { encoding: "utf8" });
  }

  it("exits 1 for a repository without a tag unless the flag allows it", () => {
    const bare = tempDir("kestrel-api-surface-");
    dirs.push(bare);
    git(bare, "init", "-q");
    files(bare, {});
    git(bare, "add", "-A");
    git(bare, "commit", "-q", "-m", "first");
    const refused = exec("--repo", bare);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("--allow-no-tag");
    expect(exec("--repo", bare, "--allow-no-tag").status).toBe(0);
  });

  it("exits 1 when git fails", () => {
    const plain = tempDir("kestrel-api-surface-");
    dirs.push(plain);
    const failed = exec("--repo", plain, "--allow-no-tag");
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("api surface: git");
  });
});

describe("the api surface since the last tag", () => {
  it("is unchanged right after the tag", () => {
    expect(checkApiSurface(tagged())).toMatchObject({
      tag: "v1.0.0",
      errors: [],
      notices: [],
      incompatible: [],
      accepted: null,
    });
  });

  it("fails on a removed export without a major bump or a Breaking entry", () => {
    const repo = tagged();
    files(repo, { exports: { ".": "./src/index.ts" } });
    const report = checkApiSurface(repo);
    expect(report.errors).toEqual([
      expect.stringContaining("package export maps: removed core exports../cast since v1.0.0"),
      expect.stringContaining("bump the major version"),
    ]);
  });

  it("fails on an export that points elsewhere, in the published map too", () => {
    const repo = tagged();
    files(repo, {
      exports: { ".": "./src/main.ts", "./cast": "./src/cast.ts" },
      publishExports: { ".": { default: "./dist/main.js" } },
    });
    expect(checkApiSurface(repo).errors.slice(0, 2)).toEqual([
      expect.stringContaining("changed core exports.. since"),
      expect.stringContaining("changed core publishConfig.exports...default since"),
    ]);
  });

  it("fails on a package that is gone", () => {
    const repo = tagged();
    rmSync(join(repo, "packages", "contracts"), { recursive: true });
    expect(checkApiSurface(repo).errors[0]).toContain("removed contracts exports");
  });

  it("only notes an added export", () => {
    const repo = tagged();
    files(repo, { exports: { ".": "./src/index.ts", "./cast": "./src/cast.ts", "./extra": "./src/extra.ts" } });
    const report = checkApiSurface(repo);
    expect(report.errors).toEqual([]);
    expect(report.notices).toEqual([
      expect.stringContaining(
        "package export maps: 1 added (additive, allowed in a minor release): core exports../extra",
      ),
    ]);
  });

  it("accepts a removed export once the major version is higher", () => {
    const repo = tagged();
    files(repo, { version: "2.0.0", exports: { ".": "./src/index.ts" } });
    expect(checkApiSurface(repo)).toMatchObject({
      errors: [],
      accepted: "the major version of packages/core is 2, the tag v1.0.0 has 1",
    });
    files(repo, { version: "1.4.0", exports: { ".": "./src/index.ts" } });
    expect(checkApiSurface(repo).errors).not.toEqual([]);
  });

  it("accepts it with an entry under Breaking in the Unreleased section, and not with one under another heading or a release", () => {
    const repo = tagged();
    const changelog = (unreleased: string, released = "- first\n"): string =>
      `# Changelog\n\n## Unreleased\n\n${unreleased}\n## 1.0.0\n\n${released}`;
    files(repo, {
      exports: { ".": "./src/index.ts" },
      changelog: changelog("### Breaking\n\n- `core`: `./cast` is gone.\n"),
    });
    expect(checkApiSurface(repo)).toMatchObject({
      errors: [],
      accepted: "## Unreleased in CHANGELOG.md has a ### Breaking entry",
    });
    files(repo, { exports: { ".": "./src/index.ts" }, changelog: changelog("### Added\n\n- something\n") });
    expect(checkApiSurface(repo).errors).not.toEqual([]);
    files(repo, {
      exports: { ".": "./src/index.ts" },
      changelog: changelog("", "### Breaking\n\n- an earlier release\n"),
    });
    expect(checkApiSurface(repo).errors).not.toEqual([]);
  });

  it("fails on a changed signature of a contract file and ignores comments, formatting and unit tests", () => {
    const repo = tagged();
    files(repo, {
      contract:
        "/** The store. */\nexport interface Store {\n\n  // reads\n  get(key: string): Promise<string | null>;\n}\n",
    });
    write(repo, "packages/contracts/src/store.test.ts", "export const unit = 2;\n");
    expect(checkApiSurface(repo)).toMatchObject({ errors: [], incompatible: [] });
    files(repo, { contract: "export interface Store {\n  get(key: number): Promise<string | null>;\n}\n" });
    expect(checkApiSurface(repo).errors[0]).toContain("packages/contracts/src: changed store.ts since v1.0.0");
  });

  it("fails on a removed contract file and only notes an added one", () => {
    const repo = tagged();
    write(repo, "packages/contracts/src/more.ts", "export type More = string;\n");
    expect(checkApiSurface(repo)).toMatchObject({
      errors: [],
      notices: [expect.stringContaining("packages/contracts/src: 1 added")],
    });
    rmSync(join(repo, "packages", "contracts", "src", "store.ts"));
    expect(checkApiSurface(repo).errors[0]).toContain("packages/contracts/src: removed store.ts since v1.0.0");
  });

  it("names a TypeScript change together with a contract change", () => {
    const repo = tagged();
    files(repo, { typescript: "6.0.0" });
    expect(checkApiSurface(repo).notices).toEqual([]);
    write(repo, "packages/contracts/src/more.ts", "export type More = string;\n");
    const notice = checkApiSurface(repo).notices.find((line) => line.includes("TypeScript 5.9.2 to 6.0.0"));
    expect(notice).toContain("review the contract diff since v1.0.0");
  });

  it("ignores the versions and the descriptions in the manifest and the OpenAPI document, and fails on a removed module or path", () => {
    const repo = tagged();
    files(repo, {
      manifest: {
        core: { version: "1.1.0" },
        modules: [{ name: "store/memory", version: "1.1.0", provides: ["store@1"] }],
      },
      openapi: {
        openapi: "3.1.0",
        paths: { "/notes": { get: { operationId: "listNotes", summary: "List all notes" } } },
      },
    });
    expect(checkApiSurface(repo)).toMatchObject({ errors: [], incompatible: [], notices: [] });
    files(repo, { manifest: { core: { version: "1.0.0" }, modules: [] } });
    expect(checkApiSurface(repo).errors[0]).toContain(
      "examples/minimal/manifest.json: removed modules[store/memory].name since v1.0.0",
    );
    files(repo, { openapi: { openapi: "3.1.0", paths: {} } });
    expect(checkApiSurface(repo).errors[0]).toContain(
      "examples/minimal/openapi.json: removed paths./notes.get.operationId since v1.0.0",
    );
  });

  it("only notes an added OpenAPI path, which a minor release may bring", () => {
    const repo = tagged();
    files(repo, {
      openapi: {
        openapi: "3.1.0",
        paths: {
          "/notes": { get: { operationId: "listNotes", summary: "List notes" } },
          "/tags": { get: { operationId: "listTags" } },
        },
      },
    });
    const report = checkApiSurface(repo);
    expect(report.errors).toEqual([]);
    expect(report.notices).toEqual([expect.stringContaining("examples/minimal/openapi.json: 1 added")]);
  });
});
