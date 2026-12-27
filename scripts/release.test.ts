import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "release.mjs");

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: Record<string, string> = {}): Promise<Outcome> {
  return new Promise((done) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr });
    });
  });
}

let root: string;
let out: string;
let server: Server | undefined;
let published: Map<string, string>;
let distTags: Map<string, Record<string, string>>;
let failing: Set<string>;

beforeEach(() => {
  root = tempDir("kestrel-release-root-");
  out = join(root, "artifacts");
  published = new Map();
  distTags = new Map([
    ["@example/alpha", {}],
    ["@example/beta", {}],
  ]);
  failing = new Set();
  for (const [dir, name] of [
    ["alpha", "@example/alpha"],
    ["beta", "@example/beta"],
  ] as const) {
    mkdirSync(join(root, "packages", dir), { recursive: true });
    writeFileSync(
      join(root, "packages", dir, "package.json"),
      JSON.stringify({ name, version: "1.2.3", files: ["index.js"] }),
    );
    writeFileSync(join(root, "packages", dir, "index.js"), `export const name = ${JSON.stringify(name)};\n`);
  }
  mkdirSync(join(root, "packages", "private-tool"), { recursive: true });
  writeFileSync(
    join(root, "packages", "private-tool", "package.json"),
    JSON.stringify({ name: "private-tool", version: "0.0.1", private: true }),
  );
});

afterEach(async () => {
  rmSync(root, { recursive: true, force: true });
  if (server !== undefined) await new Promise((done) => server?.close(done));
  server = undefined;
});

async function registry(): Promise<string> {
  server = createServer((request, response) => {
    const path = decodeURIComponent(request.url ?? "").replace(/^\//, "");
    if (failing.has(path)) {
      response.writeHead(500).end("{}");
      return;
    }
    const tagged = distTags.get(path);
    if (tagged !== undefined) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ "dist-tags": tagged }));
      return;
    }
    const integrity = published.get(path);
    if (integrity === undefined) {
      response.writeHead(404).end("{}");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ dist: { integrity } }));
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  const address = boundaryCast<AddressInfo>(server.address(), "host");
  return `http://127.0.0.1:${address.port}`;
}

function setVersion(version: string): void {
  for (const dir of ["alpha", "beta"]) {
    const file = join(root, "packages", dir, "package.json");
    writeFileSync(
      file,
      JSON.stringify({ ...boundaryCast<object>(JSON.parse(readFileSync(file, "utf8")), "json"), version }),
    );
  }
}

function planned(): { tag: string; packages: { name: string; version: string; file: string; integrity: string }[] } {
  return boundaryCast(JSON.parse(readFileSync(join(out, "release.json"), "utf8")), "json");
}

describe("release plan", () => {
  it("packs every publishable package that carries the tag version, with checksums", async () => {
    const result = await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const release = planned();
    expect(release.tag).toBe("v1.2.3");
    expect(release.packages.map((entry) => `${entry.name}@${entry.version}`)).toEqual([
      "@example/alpha@1.2.3",
      "@example/beta@1.2.3",
    ]);
    expect(readFileSync(join(out, "SHA512SUMS"), "utf8")).toMatch(
      /^[0-9a-f]{128} {2}example-alpha-1\.2\.3\.tgz\n[0-9a-f]{128} {2}example-beta-1\.2\.3\.tgz\n$/,
    );
  }, 60000);

  it("refuses a tag that does not match every publishable package version", async () => {
    const result = await run(["plan", "--tag", "v1.2.4", "--root", root, "--dir", out]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("@example/alpha@1.2.3");
  });
});

describe("release publish", () => {
  it("publishes every package whose version is not on the registry yet", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "publish @example/alpha@1.2.3 (dist-tag latest)\npublish @example/beta@1.2.3 (dist-tag latest)\n",
    );
  }, 60000);

  it("fails before publishing anything when a later package of this release is already on the registry with other content", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    published.set("@example/beta/1.2.3", "sha512-somethingelse");
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "already on the registry with different content: @example/beta@1.2.3; nothing of this release is published",
    );
    expect(result.stdout).toBe("");
  }, 60000);

  it("treats a version already published from this very artifact as done, so a failed publish can be re-run", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    const alpha = planned().packages.find((entry) => entry.name === "@example/alpha");
    published.set("@example/alpha/1.2.3", alpha?.integrity ?? "");
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "done    @example/alpha@1.2.3 (this artifact is already on the registry)\npublish @example/beta@1.2.3 (dist-tag latest)\n",
    );
  }, 60000);

  it("refuses artifacts that do not match their checksums or were built for another tag", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    const url = await registry();
    const otherTag = await run(["publish", "--tag", "v1.2.4", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: url,
    });
    expect(otherTag.code).toBe(1);
    expect(otherTag.stderr).toContain("built for v1.2.3");
    writeFileSync(join(out, "example-beta-1.2.3.tgz"), "not the packed file");
    const tampered = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: url,
    });
    expect(tampered.code).toBe(1);
    expect(tampered.stderr).toContain("example-beta-1.2.3.tgz does not match its recorded checksum");
  }, 60000);
});

describe("release publish registry existence", () => {
  it("refuses, naming the packages, when a package of the release does not exist on the registry, before anything is published and also in a dry run", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    distTags.delete("@example/beta");
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not on the registry yet: @example/beta;");
    expect(result.stderr).toContain("RELEASING.md");
    expect(result.stderr).toContain("nothing of this release is published");
    expect(result.stderr).not.toContain("@example/alpha");
    expect(result.stdout).toBe("");
  }, 60000);

  it("names every missing package at once", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    distTags.clear();
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not on the registry yet: @example/alpha, @example/beta;");
  }, 60000);

  it("refuses a missing package also when --dist-tag names the dist-tag", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    distTags.delete("@example/beta");
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run", "--dist-tag", "release-1.x"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not on the registry yet: @example/beta;");
    expect(result.stdout).toBe("");
  }, 60000);

  it("does not count a done package without a registry entry as missing", async () => {
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    const alpha = planned().packages.find((entry) => entry.name === "@example/alpha");
    published.set("@example/alpha/1.2.3", alpha?.integrity ?? "");
    distTags.delete("@example/alpha");
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "done    @example/alpha@1.2.3 (this artifact is already on the registry)\npublish @example/beta@1.2.3 (dist-tag latest)\n",
    );
  }, 60000);
});

describe("release publish dist-tag", () => {
  async function publishDryRun(version: string, extra: string[] = []): Promise<Outcome> {
    setVersion(version);
    await run(["plan", "--tag", `v${version}`, "--root", root, "--dir", out]);
    return run(["publish", "--tag", `v${version}`, "--dir", out, "--dry-run", ...extra], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
  }

  it("publishes a stable version under latest when nothing is published yet or the published latest is older", async () => {
    distTags.set("@example/alpha", { latest: "1.2.2" });
    const result = await publishDryRun("1.2.3");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "publish @example/alpha@1.2.3 (dist-tag latest)\npublish @example/beta@1.2.3 (dist-tag latest)\n",
    );
  }, 60000);

  it("publishes a version with a prerelease part under next without asking the registry for latest", async () => {
    distTags.set("@example/alpha", { latest: "9.0.0" });
    const result = await publishDryRun("1.2.4-rc.1");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "publish @example/alpha@1.2.4-rc.1 (dist-tag next)\npublish @example/beta@1.2.4-rc.1 (dist-tag next)\n",
    );
  }, 60000);

  it("publishes a version of an older major under release-<major>.x", async () => {
    distTags.set("@example/beta", { latest: "2.0.1" });
    const result = await publishDryRun("1.2.3");
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "publish @example/alpha@1.2.3 (dist-tag release-1.x)\npublish @example/beta@1.2.3 (dist-tag release-1.x)\n",
    );
  }, 60000);

  it("refuses a version below the published latest of the same major before anything is published", async () => {
    distTags.set("@example/alpha", { latest: "1.3.0" });
    const result = await publishDryRun("1.2.3");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("1.2.3 is below 1.3.0, the published latest of @example/alpha, in the same major");
    expect(result.stdout).toBe("");
  }, 60000);

  it("compares the numbers, not the strings", async () => {
    distTags.set("@example/alpha", { latest: "1.10.0" });
    const result = await publishDryRun("1.9.0");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("1.9.0 is below 1.10.0");
  }, 60000);

  it("fails on a registry answer that is neither a package nor a 404", async () => {
    failing.add("@example/beta");
    const result = await publishDryRun("1.2.3");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("the registry answered 500 for @example/beta");
    expect(result.stdout).toBe("");
  }, 60000);

  it("lets --dist-tag override the decision, also below the published latest", async () => {
    distTags.set("@example/alpha", { latest: "1.3.0" });
    const result = await publishDryRun("1.2.3", ["--dist-tag", "release-1.x"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "publish @example/alpha@1.2.3 (dist-tag release-1.x)\npublish @example/beta@1.2.3 (dist-tag release-1.x)\n",
    );
  }, 60000);

  it("does not ask for the dist-tag of a release that is already published", async () => {
    setVersion("1.2.3");
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    for (const entry of planned().packages) published.set(`${entry.name}/1.2.3`, entry.integrity);
    distTags.set("@example/alpha", { latest: "1.3.0" });
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("publish ");
  }, 60000);

  it("still chooses latest when a rerun finds part of this release published and latest already moved to it", async () => {
    setVersion("1.2.3");
    await run(["plan", "--tag", "v1.2.3", "--root", root, "--dir", out]);
    const alpha = planned().packages.find((entry) => entry.name === "@example/alpha");
    published.set("@example/alpha/1.2.3", alpha?.integrity ?? "");
    distTags.set("@example/alpha", { latest: "1.2.3" });
    const result = await run(["publish", "--tag", "v1.2.3", "--dir", out, "--dry-run"], {
      KESTREL_RELEASE_REGISTRY: await registry(),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      "done    @example/alpha@1.2.3 (this artifact is already on the registry)\npublish @example/beta@1.2.3 (dist-tag latest)\n",
    );
  }, 60000);

  it("ranks a stable version above a prerelease of the same number when comparing with the published latest", async () => {
    distTags.set("@example/alpha", { latest: "1.2.3-rc.1" });
    const result = await publishDryRun("1.2.3");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("publish @example/alpha@1.2.3 (dist-tag latest)");
  }, 60000);

  it("refuses a version below a published latest that is a prerelease of a higher number", async () => {
    distTags.set("@example/alpha", { latest: "1.3.0-rc.1" });
    const result = await publishDryRun("1.2.3");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("1.2.3 is below 1.3.0-rc.1, the published latest of @example/alpha");
  }, 60000);

  it.each([
    ["1.2.4-rc.1", "next", "1.2.4-rc.2"],
    ["1.2.4-rc.9", "next", "1.2.4-rc.10"],
    ["1.2.4-rc.1", "next", "1.2.4"],
    ["1.2.3", "release-1.x", "1.4.0"],
  ])(
    "refuses %s under %s while that dist-tag points to the higher %s",
    async (version, tag, current) => {
      distTags.set("@example/beta", tag === "next" ? { next: current } : { latest: "2.0.0", [tag]: current });
      const result = await publishDryRun(version);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(
        `@example/beta@${version} is below ${current}, which the dist-tag ${tag} points to`,
      );
      expect(result.stdout).toBe("");
    },
    60000,
  );

  it("applies the same refusal to an overriding --dist-tag and accepts a dist-tag that points lower", async () => {
    distTags.set("@example/alpha", { "release-1.x": "1.5.0" });
    const refused = await publishDryRun("1.2.3", ["--dist-tag", "release-1.x"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("@example/alpha@1.2.3 is below 1.5.0, which the dist-tag release-1.x points to");
    distTags.set("@example/alpha", { next: "1.2.4-rc.1" });
    const accepted = await publishDryRun("1.2.4-rc.2");
    expect(accepted.code).toBe(0);
    expect(accepted.stdout).toContain("publish @example/alpha@1.2.4-rc.2 (dist-tag next)");
  }, 60000);

  it.each(["", "6.0.2", "6.x", "6", "v6.1", "^6", "x", "X", "Release-6", "release 6"])(
    "rejects %j as a dist-tag",
    async (name) => {
      const result = await run(["publish", "--tag", "v1.2.3", "--dist-tag", name]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("is not usable as a dist-tag");
    },
  );

  it.each(["release-6.x", "next", "latest"])(
    "accepts %j as a dist-tag",
    async (name) => {
      const result = await publishDryRun("1.2.3", ["--dist-tag", name]);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`(dist-tag ${name})`);
    },
    60000,
  );
});
