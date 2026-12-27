import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import {
  filesUnder,
  rowsOf,
  started,
  withDatabase,
  type Changes,
  type Json,
  type Site,
} from "./__fixtures__/emptyTextSite.ts";

const text = { type: "text" };
const FIELDS = { section: text, code: text, kind: text, note: text, remark: text, free: text };
const EMPTY = { section: "", code: "", kind: "", note: "", remark: "", free: "" };

const inPages = (own: Json, key: string, more: Json): Json => {
  const types = boundaryCast<Record<string, Json>>(own[key], "host");
  return { ...own, [key]: { ...types, pages: { ...types.pages, ...more } } };
};

const withFields = (use: string, own: Json): Json => {
  if (use !== "content-default") return own;
  const { pages } = boundaryCast<{ pages: { fields: Json } }>(own.types, "host");
  return inPages(own, "types", { fields: { ...pages.fields, ...FIELDS } });
};

const CHANGES: Changes = {
  config(use, own) {
    if (use === "site-default")
      return inPages(own, "routes", {
        liveWhen: { status: "published", section: { ne: "intern" }, code: "", kind: { in: ["", "offer"] } },
      });
    if (use !== "content-default") return own;
    return {
      ...withFields(use, own),
      liveWhen: { pages: { status: "published", note: { ne: "hidden" } } },
      unfilteredPipelines: { pages: ["listPages", "readPage"] },
    };
  },
  steps: {
    listPages: [
      "authn.identifyUser",
      "authz.require:pages.read",
      "content.list:pages?status=published&remark=",
      "authz.fields:pages?shape=list",
    ],
    resolvePage: [
      "authn.identifyUser",
      "authz.require:pages.read",
      "redirects.lookup",
      "site.resolve:pages?home=home&status=published&section=public&code=&kind=",
      "authz.fields:pages?shape=item",
    ],
  },
};

describe("examples/minimal: conditions on a text field with the empty text in it", () => {
  let dataDir = "";
  let site: Site | undefined;
  let page = "";
  let files: string[] = [];
  const pageFiles = (): string[] =>
    filesUnder(join(dataDir, "blobs", "site"))
      .map((file) => file.split(" ")[0] ?? "")
      .filter((name) => name.startsWith("preise"));

  const delivered = (): Json => rowsOf(dataDir, "delivery_publish_status").find(({ locale }) => locale === "de") ?? {};

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-conditions-");
    const old = await started(dataDir, { config: withFields });
    page = String((await old.saved("POST", "/pages", { slug: "preise", title: "Preise", status: "published" })).id);
    await vi.waitFor(() => expect(pageFiles()).not.toEqual([]), { timeout: 30_000 });
    files = pageFiles();
    await old.stop();
    withDatabase(dataDir, (db) =>
      db.exec(
        `UPDATE pages SET ${Object.keys(EMPTY)
          .map((field) => `${field} = ''`)
          .join(", ")}; DELETE FROM kestrel_storage_versions WHERE module = 'content/default'`,
      ),
    );
    site = await started(dataDir, CHANGES);
  });
  afterAll(async () => {
    await site?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("keeps the empty text in the fields a route, a module or a step reads, and stores null in every other one", () => {
    expect(rowsOf(dataDir, "pages")).toEqual([expect.objectContaining({ ...EMPTY, free: null })]);
  });

  it("keeps the page when the site is published again, at the same address and in every list", async () => {
    const first = delivered();
    await site!.saved("POST", "/admin/publish-all/pages", {});
    await expect.poll(() => delivered().version, { timeout: 20_000 }).toBeGreaterThan(Number(first.version));
    expect(delivered()).toMatchObject({ state: "live", path: "/preise" });
    expect(pageFiles()).toEqual(files);
    expect((await site!.saved("GET", "/pages")).total).toBe(1);
    expect(rowsOf(dataDir, "site_paths")).toMatchObject([{ docId: page, tail: "preise" }]);
  });

  it("stores what is sent for such a field unchanged, the empty text and null", async () => {
    expect(await site!.saved("PATCH", `/pages/${page}`, { note: null, free: "" })).toMatchObject({
      note: null,
      free: null,
    });
    expect(await site!.saved("PATCH", `/pages/${page}`, { note: "" })).toMatchObject({ note: "" });
    expect((await site!.saved("GET", `/admin/pages/${page}/revisions`)).total).toBe(3);
  });
});
