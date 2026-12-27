import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { upgradingDocs, upgradingDocsUrl } from "./ruleHelpers.ts";
import { toolVersion } from "./versions.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS_FILE = join(HERE, "..", "..", "..", "docs", "upgrading.md");

function slugify(heading: string): string {
  return heading
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9 _-]/g, "")
    .replace(/\s+/g, "-");
}

function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  for (const line of markdown.split("\n")) {
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (match) anchors.add(slugify(match[1]!));
  }
  return anchors;
}

function emptyTargets(markdown: string): Set<string> {
  return new Set([...markdown.matchAll(/<a id="([a-z0-9-]+)"><\/a>/g)].map((m) => m[1]!));
}

const PUBLISHED_6X_ANCHORS: readonly string[] = [
  "authz-anonymous-read-only",
  "authz-field-grant-unknown",
  "authz-media-list",
  "boot-code",
  "boot-dependency-cycle",
  "config-unset-env",
  "cutover",
  "data-blobstore-scan-incomplete",
  "data-blobstore-tmp-suffix",
  "data-config-load-failed",
  "data-media-layout",
  "data-redirect-reserved-paths",
  "data-site-media-leftovers",
  "data-translation-slug",
  "delivery-dependents",
  "delivery-export-llms",
  "delivery-index-triggers",
  "delivery-restore-check",
  "delivery-robots-policy",
  "delivery-site-url",
  "deps-host-outdated",
  "deps-kestrel-range",
  "deps-zod-range",
  "events-images-variants-changed",
  "http-trusted-proxies",
  "imports-contract-helpers",
  "imports-redirects-impl",
  "imports-removed-export",
  "load",
  "model-underscore-field",
  "modules-delivery-media",
  "modules-emits",
  "modules-event-bus",
  "modules-event-delivery",
  "modules-images-media-option",
  "modules-images-render-timeout",
  "modules-media-public-path",
  "modules-references-media-target",
  "not-checked",
  "offer-event-queue",
  "pipelines-field-step",
  "pipelines-images-plan",
  "pipelines-images-resume-cron",
  "pipelines-media-delete-order",
  "pipelines-media-repair",
  "pipelines-media-serve",
  "pipelines-optional-read-order",
  "pipelines-public-write",
  "pipelines-query-body-member",
  "pipelines-require-role",
  "pipelines-unwritten-optional-read",
  "pipelines-verified-user",
  "plugin-hook-failed",
  "preview-edit-refused",
  "redirects-requires-persistence",
  "responses-anonymous-fields",
  "responses-binary-cache-control",
  "responses-breaking-step-shapes",
  "responses-delivery-members",
  "responses-thrown-error-text",
  "runtime-anonymous-media-list",
  "runtime-authz-anonymous-floor",
  "runtime-bus-handler-throws",
  "runtime-bus-subscriber-queue",
  "runtime-restore-freshness",
  "runtime-single-process",
  "runtime-sort-field-grant",
  "runtime-user-cleanup-guard",
  "sandbox-blobstore-standin",
  "sandbox-unmatched-entry",
  "scripts-kestrel-binaries",
  "site-path-events",
  "site-path-wiring",
  "site-routed-slug-unique",
  "steps-closed-event-input",
  "steps-ctx-done-terminal-output",
  "steps-output-fold",
  "steps-removed",
  "steps-terminal-output",
  "steps-undeclared-output",
  "steps-undeclared-required",
  "tests-run-pipeline-validates",
  "types-breaking-signatures",
  "updating-within-6x",
  "zod-describe-order",
  "zod-object-default",
  "zod-record-key",
];

function referencedAnchors(): Set<string> {
  const anchors = new Set<string>();
  for (const name of readdirSync(HERE)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    const source = readFileSync(join(HERE, name), "utf8");
    for (const m of source.matchAll(/docs\/upgrading\.md#([a-z0-9-]+)|upgradingDocs\("([a-z0-9-]+)"\)/g))
      anchors.add((m[1] ?? m[2])!);
  }
  return anchors;
}

describe("every docs/upgrading.md#<anchor> a finding links to exists as a heading", () => {
  it("has no dangling anchor", () => {
    const anchors = headingAnchors(readFileSync(DOCS_FILE, "utf8"));
    const referenced = referencedAnchors();
    expect(referenced.size).toBeGreaterThan(0);
    const missing = [...referenced].filter((a) => !anchors.has(a));
    expect(missing).toEqual([]);
  });
});

describe("the anchors the published 6.x CLI links findings to", () => {
  it("each resolves in docs/upgrading.md, as a heading or an empty target", () => {
    const markdown = readFileSync(DOCS_FILE, "utf8");
    const resolvable = new Set([...headingAnchors(markdown), ...emptyTargets(markdown)]);
    expect(PUBLISHED_6X_ANCHORS.filter((a) => !resolvable.has(a))).toEqual([]);
  });

  it("the empty targets sit in the section that sends a 5.x project to the 6.x CLI and the guide at v6.1.0", () => {
    const markdown = readFileSync(DOCS_FILE, "utf8");
    const start = markdown.indexOf("## Coming from 5.x");
    const section = markdown.slice(start, markdown.indexOf("\n## ", start + 1));
    expect(section).toContain("npx @michaelthielemann/kestrel-cli@6 upgrade");
    expect(section).toContain("https://github.com/MichaelThielemann/kestrel/blob/v6.1.0/docs/upgrading.md");
    expect(emptyTargets(section)).toEqual(emptyTargets(markdown));
    const headings = headingAnchors(markdown);
    expect([...emptyTargets(markdown)].filter((a) => headings.has(a))).toEqual([]);
  });
});

describe("the link of a finding", () => {
  it("points at docs/upgrading.md of the tag of this engine's own version", () => {
    const version = toolVersion();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(upgradingDocs("deps-kestrel-range")).toBe(
      `https://github.com/MichaelThielemann/kestrel/blob/v${version}/docs/upgrading.md#deps-kestrel-range`,
    );
    expect(upgradingDocs()).toBe(`https://github.com/MichaelThielemann/kestrel/blob/v${version}/docs/upgrading.md`);
  });

  it("names the tag of a prerelease as it is, and main when the version is unknown", () => {
    expect(upgradingDocsUrl("7.0.0-rc.1")).toBe(
      "https://github.com/MichaelThielemann/kestrel/blob/v7.0.0-rc.1/docs/upgrading.md",
    );
    expect(upgradingDocsUrl("0.0.0")).toBe("https://github.com/MichaelThielemann/kestrel/blob/main/docs/upgrading.md");
  });
});
