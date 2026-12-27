import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, defineModule, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import {
  CORRECTIONS_LIMIT,
  NOTES_CORRECTIONS,
  unmergedCorrections,
  WRITTEN_LIMIT,
  type Correction,
  type Corrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));
const PASSWORD = "  a long pass phrase ";

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

async function configIn(dataDir: string): Promise<KestrelConfigInput> {
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  return {
    ...loaded,
    http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Record<string, unknown>>(m.config, "host");
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
        return { ...m, config: { ...own, file: ":memory:" } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
        return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      return m;
    }),
  };
}

const named = (...corrections: Correction[]): Corrections => ({ corrections, total: corrections.length });

let stores: { db: Persistence; content: Content } | undefined;
const storeAccess = defineModule({
  name: "test/stores",
  provides: [],
  requires: [PERSISTENCE, CONTENT],
  configSchema: z.object({}).strict(),
  async setup(_config, deps) {
    stores = { db: deps.get(PERSISTENCE), content: deps.get(CONTENT) };
    return stores;
  },
});

describe("examples/minimal: a write that corrects a name or an address says so", () => {
  let kestrel: Kestrel | undefined;
  let dataDir = "";
  let base = "";
  let token = "";

  const request = async (method: string, path: string, json?: unknown, form?: FormData): Promise<Answer> => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (json !== undefined) headers["content-type"] = "application/json";
    const body = form ?? (json === undefined ? undefined : JSON.stringify(json));
    const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
    return { status: response.status, json: boundaryCast<Record<string, unknown>>(await response.json(), "json") };
  };
  const saved = async (
    method: string,
    path: string,
    json?: unknown,
    form?: FormData,
  ): Promise<Record<string, unknown>> => {
    const answer = await request(method, path, json, form);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.json)}`).toBe(200);
    return answer.json;
  };
  const upload = (folder: string, ...names: string[]): FormData => {
    const form = new FormData();
    form.set("folder", folder);
    for (const name of names) form.append("file", new Blob([`%PDF-1.4\n${name}`], { type: "application/pdf" }), name);
    return form;
  };

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-corrections-");
    const config = await configIn(dataDir);
    const modules = { ...(await loadModules(root, config)), "test/stores": storeAccess };
    kestrel = await boot({
      config: { ...config, modules: [...config.modules, { use: "test/stores", config: {} }] },
      modules,
      pipelines: await loadPipelines(root, "pipelines"),
      root,
      validateOutput: true,
    });
    const started = await kestrel.start();
    base = `http://127.0.0.1:${started.http?.port ?? 0}`;
    token = String((await saved("POST", "/login", { username: "admin", password: "kestrel-demo" })).token);
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("answers a new user with the stored name and roles and names both corrections, but no password", async () => {
    const created = await saved("POST", "/users", {
      username: "  Max\u0007 ",
      password: PASSWORD,
      roles: ["admin", "editor "],
    });
    expect(created).toMatchObject({ username: "Max", roles: ["admin", "editor"] });
    expect(created._corrected).toEqual(
      named(
        { path: "/username", written: "Max", changes: ["edge-white-space", "control-characters"], removed: ["U+0007"] },
        { path: "/roles/1", written: "editor", changes: ["edge-white-space"] },
      ),
    );
    expect(JSON.stringify(created)).not.toContain("pass phrase");
    expect((await request("POST", "/login", { username: "Max", password: PASSWORD.trim() })).status).toBe(401);
    expect((await request("POST", "/login", { username: "Max", password: PASSWORD })).status).toBe(200);
  });

  it("serves a file and hands it over under letters outside Latin, by the address it answers", async () => {
    const item = await saved("POST", "/media", undefined, upload("scripts", "\u0444\u043e\u0442\u043e.pdf"));
    expect(item).toMatchObject({
      filename: "\u0444\u043e\u0442\u043e.pdf",
      path: `/media/${String(item.id)}/%D1%84%D0%BE%D1%82%D0%BE.pdf`,
    });
    const headers = { authorization: `Bearer ${token}` };
    expect((await fetch(`${base}${String(item.path)}`, { headers })).status).toBe(200);
    const downloaded = await fetch(`${base}/media/${String(item.id)}/file`, { headers });
    expect([downloaded.status, downloaded.headers.get("content-disposition")]).toEqual([
      200,
      expect.stringContaining("filename*=UTF-8''%D1%84%D0%BE%D1%82%D0%BE.pdf"),
    ]);
  });

  it("answers a new user without the member when nothing was corrected", async () => {
    expect(
      await saved("POST", "/users", { username: "Clean Name", password: PASSWORD, roles: ["editor"] }),
    ).not.toHaveProperty("_corrected");
  });

  it("refuses a user name nothing is left of", async () => {
    for (const username of [" ", "\u0007 "])
      expect((await request("POST", "/users", { username, password: PASSWORD })).status).toBe(400);
  });

  it("names what a changed user name and changed roles are stored as, and reads without the member", async () => {
    const { id } = await saved("POST", "/users", { username: "rename-me", password: PASSWORD, roles: ["editor"] });
    const renamed = await saved("PATCH", `/users/${String(id)}`, {
      username: "Rene\u0301",
      roles: ["\teditor", "admin"],
    });
    expect(renamed).toMatchObject({ username: "Ren\u00e9", roles: ["editor", "admin"] });
    expect(renamed._corrected).toEqual(
      named(
        { path: "/username", written: "Ren\u00e9", changes: ["unicode-form"] },
        { path: "/roles/0", written: "editor", changes: ["control-characters"], removed: ["U+0009"] },
      ),
    );
    expect(await saved("GET", `/users/${String(id)}`)).not.toHaveProperty("_corrected");
    expect(await saved("PATCH", `/users/${String(id)}`, { username: "Ren\u00e9" })).not.toHaveProperty("_corrected");
  });

  it("still signs in an account stored with a control character and keeps its name when its roles change", async () => {
    const { id } = await saved("POST", "/users", { username: "stored-before", password: PASSWORD, roles: ["editor"] });
    expectOk(
      await stores!.db.updateOne("authn_users", String(id), { username: "sto\u0007red", usernameKey: "sto\u0007red" }),
    );
    expect((await request("POST", "/login", { username: "sto\u0007red", password: PASSWORD })).status).toBe(200);
    const changed = await saved("PATCH", `/users/${String(id)}`, { roles: ["admin"] });
    expect(changed).toMatchObject({ username: "sto\u0007red", roles: ["admin"] });
    expect(changed).not.toHaveProperty("_corrected");
    expect((await request("POST", "/login", { username: "sto\u0007red", password: PASSWORD })).status).toBe(200);
  });

  it("answers the stored redirect rules and points at the row and the field it corrected", async () => {
    const stored = await saved("PUT", "/redirects", {
      rules: [
        { from: "/a", to: "/b" },
        { from: " c/ ", to: "d", status: "302" },
        { from: "/e", to: "https://example.org/ " },
      ],
    });
    expect(stored.rules).toEqual([
      { from: "/a", to: "/b" },
      { from: "/c", to: "/d", status: "302" },
      { from: "/e", to: "https://example.org/" },
    ]);
    expect(stored.redirects).toMatchObject({ skipped: [] });
    expect(stored._corrected).toEqual(
      named(
        { path: "/rules/1/from", written: "/c", changes: ["edge-white-space", "address-form"] },
        { path: "/rules/1/to", written: "/d", changes: ["address-form"] },
        { path: "/rules/2/to", written: "https://example.org/", changes: ["edge-white-space"] },
      ),
    );
    expect(await saved("GET", "/redirects")).not.toHaveProperty("_corrected");
    expect(await saved("PUT", "/redirects", { rules: stored.rules })).not.toHaveProperty("_corrected");
  });

  it("answers the stored navigation and the links of a page with the addresses it corrected", async () => {
    const settings = await saved("PUT", "/settings", {
      title: "Site",
      navigation: [{ label: " About ", path: " /about\t", children: [{ label: "Team", path: "/te\u0007am" }] }],
    });
    expect(settings.navigation).toEqual([
      { label: " About ", path: "/about", children: [{ label: "Team", path: "/team" }] },
    ]);
    expect(settings._corrected).toEqual(
      named(
        {
          path: "/navigation/0/path",
          written: "/about",
          changes: ["edge-white-space", "control-characters"],
          removed: ["U+0009"],
        },
        {
          path: "/navigation/0/children/0/path",
          written: "/team",
          changes: ["control-characters"],
          removed: ["U+0007"],
        },
      ),
    );
    expect(
      (await request("PUT", "/settings", { title: "Site", navigation: [{ label: "About", path: "   " }] })).status,
    ).toBe(400);
    const hero = (cta: Record<string, unknown>) => ({ type: "hero", props: { heading: null, cta } });
    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Linked",
      slug: "linked",
      body: [
        hero({ type: "external", url: " https://example.org/ " }),
        hero({ type: "email", email: "a@example.org " }),
        hero({ type: "tel", tel: " +49 30 1" }),
        hero({ type: "internal", hash: "#top" }),
      ],
    });
    expect(page.body).toEqual([
      hero({ type: "external", url: "https://example.org/" }),
      hero({ type: "email", email: "a@example.org" }),
      hero({ type: "tel", tel: "+49 30 1" }),
      hero({ type: "internal", hash: "top" }),
    ]);
    expect(boundaryCast<Corrections>(page._corrected, "json").corrections.map(({ path }) => path)).toEqual([
      "/body/0/props/cta/url",
      "/body/1/props/cta/email",
      "/body/2/props/cta/tel",
      "/body/3/props/cta/hash",
    ]);
  });

  it("leaves a long stored address out of the member and keeps it in the answer itself", async () => {
    const to = `/${"x".repeat(WRITTEN_LIMIT)}`;
    const stored = await saved("PUT", "/redirects", { rules: [{ from: "/a", to: `${to} ` }] });
    expect(stored.rules).toEqual([{ from: "/a", to }]);
    expect(stored._corrected).toEqual(named({ path: "/rules/0/to", changes: ["edge-white-space"] }));
  });

  it("names the first corrections of a long list and counts all of them", async () => {
    const count = CORRECTIONS_LIMIT + 10;
    const stored = await saved("PUT", "/redirects", {
      rules: Array.from({ length: count }, (_, i) => ({ from: `/r${i} `, to: "/b" })),
    });
    const answered = boundaryCast<Corrections>(stored._corrected, "json");
    expect(answered.total).toBe(count);
    expect(answered.corrections.map(({ written }) => written)).toEqual(
      Array.from({ length: CORRECTIONS_LIMIT }, (_, i) => `/r${i}`),
    );
  });

  it("refuses an address of slashes and white space only, which would stand for the home page, unless it is a single slash", async () => {
    for (const address of ["/ /", " // ", "/\u0007/", "/ "]) {
      for (const field of ["from", "to"] as const) {
        const answer = await request("PUT", "/redirects", {
          rules: [
            { from: "/a", to: "/b" },
            { from: "/c", to: "/d", [field]: address },
          ],
        });
        expect([answer.status, answer.json.details], JSON.stringify([address, field])).toEqual(
          address === "/ "
            ? [200, undefined]
            : [
                400,
                {
                  row: 2,
                  field,
                  reason: "only-slashes",
                  fields: [
                    {
                      field: "rules",
                      path: `/rules/1/${field}`,
                      message: String(answer.json.error).replace(/^redirects: /, ""),
                    },
                  ],
                },
              ],
        );
        if (answer.status === 400)
          expect(answer.json.error).toBe(
            `redirects: Row 2: "${field === "from" ? "From" : "To"}" consists of slashes and white space only, so it names no page; write / for the home page, or the address of another page`,
          );
      }
    }
  });

  it("judges a redirect target after the correction", async () => {
    for (const [to, reason] of [
      ["/\u0007/evil.org", "protocol-relative"],
      ["java\u0007script:alert(1)", "unsupported-scheme"],
      ["\u0007 ", "blank"],
    ] as const) {
      const refused = await request("PUT", "/redirects", { rules: [{ from: "/a", to }] });
      expect(refused.status, to).toBe(400);
      expect(refused.json.details).toEqual({
        row: 1,
        field: "to",
        reason,
        fields: [
          { field: "rules", path: "/rules/0/to", message: String(refused.json.error).replace(/^redirects: /, "") },
        ],
      });
    }
  });

  it("stores exactly the address it applies, but for the letter case of an external scheme", async () => {
    const froms = [
      "/a",
      "a",
      " /a",
      "/a/",
      "/a//",
      "/a /",
      "/a\u0085",
      "a/*/",
      "/blog/**/ ",
      "/Rene\u0301",
      "/a//b",
      " / ",
      "/",
    ];
    const tos = ["/x", "x", " /x/ ", "/x\u009f", "https://example.org/x ", "HTTPS://Example.org/x"];
    const pairs = [
      ...froms.flatMap((from) => tos.map((to) => [from, to] as const)),
      ["/a", "?q=1"] as const,
      ["/a", "#top"] as const,
    ];
    for (const [from, to] of pairs) {
      const stored = await saved("PUT", "/redirects", { rules: [{ from, to }] });
      const [rule] = boundaryCast<Array<{ from: string; to: string }>>(stored.rules, "json");
      const [applied] = boundaryCast<Array<{ from: string; target: string }>>(
        await saved("GET", "/redirects.json"),
        "json",
      );
      const scheme = to.startsWith("HTTPS:") ? rule!.to.replace("HTTPS:", "https:") : rule!.to;
      expect({ from: applied!.from, to: applied!.target }, JSON.stringify([from, to])).toEqual({
        from: rule!.from,
        to: scheme,
      });
    }
  });

  it("applies a rule stored with white space as before, corrects it on the next save and keeps skipping one with a control character", async () => {
    const rules = [
      { from: " /old ", to: " /new " },
      { from: "/bell\u0007", to: "/new" },
    ];
    expectOk(await stores!.content.set("redirects", { rules }));
    const live = async () =>
      boundaryCast<Array<{ from: string }>>(await saved("GET", "/redirects.json"), "json").map((rule) => rule.from);
    expect(await live()).toEqual(["/old"]);
    const read = await saved("GET", "/redirects");
    expect(read.rules).toEqual(rules);
    const next = await saved("PUT", "/redirects", { rules: [rules[0]] });
    expect(next.rules).toEqual([{ from: "/old", to: "/new" }]);
    expect(boundaryCast<Corrections>(next._corrected, "json").corrections.map(({ path }) => path)).toEqual([
      "/rules/0/from",
      "/rules/0/to",
    ]);
    expect(await live()).toEqual(["/old"]);
  });

  it("answers the stored folder of an upload, also of one that stored nothing, and of several files", async () => {
    const corrected = named({
      path: "/folder",
      written: "docs/2026",
      changes: ["edge-white-space", "control-characters", "address-form"],
      removed: ["U+0007"],
    });
    const first = await saved("POST", "/media", undefined, upload("/docs / 2026\u0007", "a.pdf"));
    expect(first).toMatchObject({ folder: "docs/2026", _corrected: corrected });
    expect(await saved("POST", "/media", undefined, upload("/docs / 2026\u0007", "a.pdf"))).toMatchObject({
      id: first.id,
      _corrected: corrected,
    });
    expect(await saved("POST", "/media", undefined, upload("/docs / 2026\u0007", "b.pdf", "c.pdf"))).toMatchObject({
      items: [{ folder: "docs/2026" }, { folder: "docs/2026" }],
      _corrected: corrected,
    });
    expect(await saved("POST", "/media", undefined, upload("docs/2026", "d.pdf"))).not.toHaveProperty("_corrected");
  });

  it("names no correction for several files that are all refused, since none is stored", async () => {
    const refused = await saved("POST", "/media", undefined, upload(" a b ", "e.pdf", "f.pdf"));
    expect(refused).toMatchObject({
      items: [],
      ids: [],
      errors: [
        { filename: "e.pdf", status: 400 },
        { filename: "f.pdf", status: 400 },
      ],
    });
    expect(refused).not.toHaveProperty("_corrected");
  });

  it("answers the stored folder of a moved item, of a new folder and of a renamed one", async () => {
    const { id } = await saved("POST", "/media", undefined, upload("", "move.pdf"));
    expect(await saved("PATCH", `/media/${String(id)}`, { folder: " moved " })).toMatchObject({
      folder: "moved",
      _corrected: named({ path: "/folder", written: "moved", changes: ["edge-white-space"] }),
    });
    expect(await saved("POST", "/media/folders", { path: "new/ folder" })).toMatchObject({
      folder: "new/folder",
      _corrected: named({ path: "/path", written: "new/folder", changes: ["edge-white-space"] }),
    });
    expect(await saved("PATCH", "/media/folders/new/folder", { path: "new//other" })).toMatchObject({
      folder: "new/other",
      _corrected: named({ path: "/path", written: "new/other", changes: ["address-form"] }),
    });
    expect(await saved("POST", "/media/folders", { path: "plain" })).not.toHaveProperty("_corrected");
  });

  const prose = (...texts: string[]) => texts.map((body) => ({ type: "prose", props: { body } }));

  it("names what cleaning took out of the HTML of a page, per text and without its content", async () => {
    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Cleaned",
      slug: "cleaned",
      body: prose(
        "<p>fine<br/></p>",
        '<p onclick="steal(1)">a<script>steal(2)</script></p><p onclick="steal(3)">b</p>',
      ),
    });
    const expected = named({
      path: "/body/1/props/body",
      changes: ["disallowed-markup"],
      markup: {
        removed: [
          { element: "p", attribute: "onclick", count: 2 },
          { element: "script", count: 1 },
        ],
        total: 3,
      },
    });
    expect(page._corrected).toEqual(expected);
    expect(JSON.stringify(page)).not.toContain("steal");
    const changed = await saved("PATCH", `/pages/${String(page.id)}?expectedUpdatedAt=${String(page.updatedAt)}`, {
      body: prose('<a href="javascript:steal(4)">c</a>'),
    });
    expect(changed._corrected).toEqual(
      named({
        path: "/body/0/props/body",
        changes: ["disallowed-markup"],
        markup: { removed: [{ element: "a", attribute: "href", count: 1 }], total: 1 },
      }),
    );
  });

  it("stores the letters and the start of a list together, small and capital letters apart", async () => {
    const lists = ["a", "A", "i", "I", "1"].map((type) => `<ol start="3" type="${type}"><li>Hall</li></ol>`);
    const kept = await saved("POST", "/pages", {
      status: "draft",
      title: "Lettered",
      slug: "lettered",
      body: prose(...lists),
    });
    expect(kept).not.toHaveProperty("_corrected");
    expect(kept.body).toEqual(prose(...lists));
    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Dotted",
      slug: "dotted",
      body: prose('<ol start="3" type="disc"><li>Hall</li></ol>'),
    });
    expect(page.body).toEqual(prose('<ol start="3"><li>Hall</li></ol>'));
    expect(page._corrected).toEqual(
      named({
        path: "/body/0/props/body",
        changes: ["disallowed-markup"],
        markup: { removed: [{ element: "ol", attribute: "type", count: 1 }], total: 1 },
      }),
    );
  });

  it("stores the number a list starts at, and names a start that is none", async () => {
    const list = '<ol start="3"><li>Hall</li></ol>';
    const kept = await saved("POST", "/pages", { status: "draft", title: "Listed", slug: "listed", body: prose(list) });
    expect(kept).not.toHaveProperty("_corrected");
    expect(kept.body).toEqual(prose(list));
    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Numbered",
      slug: "numbered",
      body: prose(list.replace('"3"', '"third"')),
    });
    expect(page.body).toEqual(prose(list.replace(' start="3"', "")));
    expect(page._corrected).toEqual(
      named({
        path: "/body/0/props/body",
        changes: ["disallowed-markup"],
        markup: { removed: [{ element: "ol", attribute: "start", count: 1 }], total: 1 },
      }),
    );
  });

  it("puts everything it corrected in one text in one entry", async () => {
    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Both",
      slug: "both",
      body: prose("<p>a\u0000</p><script>1</script>"),
    });
    expect(page._corrected).toEqual(
      named({
        path: "/body/0/props/body",
        changes: ["control-characters", "disallowed-markup"],
        removed: ["U+0000"],
        markup: { removed: [{ element: "script", count: 1 }], total: 1 },
      }),
    );
  });

  it("says nothing about HTML that is only spelled another way", async () => {
    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Spelled",
      slug: "spelled",
      body: prose("<P class=''>a<br/>b&nbsp;c</P><!-- d -->", '<a target=_blank href="/x">e</a>', "1 < 2 & 3"),
    });
    expect(page).not.toHaveProperty("_corrected");
  });

  it("names the first texts it cleaned in a long page and counts all of them", async () => {
    const count = CORRECTIONS_LIMIT + 7;
    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Long",
      slug: "long",
      body: prose(...Array.from({ length: count }, (_, i) => `<font>${i}</font>`)),
    });
    const answered = boundaryCast<Corrections>(page._corrected, "json");
    expect(answered.total).toBe(count);
    expect(answered.corrections.map(({ path }) => path)).toEqual(
      Array.from({ length: CORRECTIONS_LIMIT }, (_, i) => `/body/${i}/props/body`),
    );
  });

  it("names what it took out when a revision stored raw is restored", async () => {
    const page = await saved("POST", "/pages", { status: "draft", title: "Raw", slug: "raw", body: prose("<p>a</p>") });
    const revision = expectOk(
      await stores!.db.findMany<{ id: string; snapshot: unknown }>("revisions_entries", {
        documentId: String(page.id),
      }),
    ).items[0]!;
    expectOk(
      await stores!.db.updateOne("revisions_entries", revision.id, {
        snapshot: JSON.parse(JSON.stringify(revision.snapshot).replace("<p>a</p>", "<iframe></iframe><p>a</p>")),
      }),
    );
    const restored = await saved(
      "POST",
      `/admin/pages/${String(page.id)}/revisions/${revision.id}/restore?expectedUpdatedAt=${String(page.updatedAt)}`,
    );
    expect(restored._corrected).toEqual(
      named({
        path: "/body/0/props/body",
        changes: ["disallowed-markup"],
        markup: { removed: [{ element: "iframe", count: 1 }], total: 1 },
      }),
    );
  });

  const svg = (inside: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4">${inside}</svg>`;
  const images = (...files: [name: string, type: string, data: string][]): FormData => {
    const form = new FormData();
    form.set("folder", "images");
    for (const [name, type, data] of files) form.append("file", new Blob([data], { type }), name);
    return form;
  };

  it("names what it took out of an uploaded SVG, by the place of the file", async () => {
    const drawn = await saved(
      "POST",
      "/media",
      undefined,
      images([
        "drawn.svg",
        "image/svg+xml",
        svg('<rect width="1" height="1" onload="steal(1)"/><script>steal(2)</script>'),
      ]),
    );
    expect(drawn._corrected).toEqual(
      named({
        path: "/files/0",
        changes: ["disallowed-markup"],
        markup: {
          removed: [
            { element: "rect", attribute: "onload", count: 1 },
            { element: "script", count: 1 },
          ],
          total: 2,
        },
      }),
    );
    expect(
      await saved(
        "POST",
        "/media",
        undefined,
        images([
          "plain.svg",
          "image/svg+xml",
          svg('<style>.a{fill:red}</style><rect class="a" width="2" height="1" style="stroke:blue"/>'),
        ]),
      ),
    ).not.toHaveProperty("_corrected");
  });

  it("names of several files only those that are stored, each at its place", async () => {
    const evil = (n: number) => svg(`<rect width="${n}" height="1"/><script>steal()</script>`);
    const several = await saved(
      "POST",
      "/media",
      undefined,
      images(
        ["one.svg", "image/svg+xml", evil(5)],
        ["page.html", "text/html", "<p>refused</p>"],
        ["three.svg", "image/svg+xml", evil(6)],
      ),
    );
    expect(several.errors).toMatchObject([{ filename: "page.html" }]);
    expect(boundaryCast<Corrections>(several._corrected, "json").corrections.map(({ path }) => path)).toEqual([
      "/files/0",
      "/files/2",
    ]);
  });

  it("corrects nothing in a text or a drawing that nests too deep but refuses it, and still reads a stored one", async () => {
    const details = { reason: "markup-too-deep", depth: 513, limit: 512 };
    const deep = "<b>".repeat(1_048_000 / 3);
    const refused = await request("POST", "/pages", {
      status: "draft",
      title: "Deep",
      slug: "deep",
      body: prose("<p>a</p>", deep),
    });
    expect(refused).toMatchObject({
      status: 400,
      json: { code: "VALIDATION", details: { ...details, field: "body", path: "/body/1/props/body" } },
    });
    expect(
      await request(
        "POST",
        "/media",
        undefined,
        images(["plain.svg", "image/svg+xml", svg("<g/>")], ["deep.svg", "image/svg+xml", svg("<g>".repeat(600))]),
      ),
    ).toMatchObject({ status: 400, json: { details: { ...details, field: "file", path: "/files/1" } } });

    const page = await saved("POST", "/pages", {
      status: "draft",
      title: "Stored",
      slug: "stored",
      body: prose("<p>a</p>"),
    });
    expectOk(await stores!.db.updateOne("pages", String(page.id), { body__de: prose(deep) }));
    const read = await saved("GET", `/admin/pages/${String(page.id)}`);
    expect(read.body).toEqual(prose(deep));
    const renamed = await saved("PATCH", `/pages/${String(page.id)}?expectedUpdatedAt=${String(read.updatedAt)}`, {
      title: "Renamed",
    });
    expect(renamed).toMatchObject({ title: "Renamed", body: prose(deep) });
    expect(
      await request("PATCH", `/pages/${String(page.id)}?expectedUpdatedAt=${String(renamed.updatedAt)}`, {
        body: prose(deep),
      }),
    ).toMatchObject({ status: 400, json: { details } });
  });

  it("refuses a folder name that is empty or leads upwards after the correction", async () => {
    for (const path of [" ", " / ", "\u0007.\u0007.", "a b"])
      expect((await request("POST", "/media/folders", { path })).status, JSON.stringify(path)).toBe(400);
  });
});

describe("examples/minimal: pipelines whose steps correct a name or an address", () => {
  const booted: Array<{ kestrel: Kestrel; dataDir: string }> = [];

  afterEach(async () => {
    for (const { kestrel, dataDir } of booted.splice(0)) {
      await kestrel.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const bootWith = async (...own: PipelineDefinition[]): Promise<Kestrel> => {
    const dataDir = tempDir("kestrel-minimal-corrections-");
    const config = await configIn(dataDir);
    const names = new Set(own.map(({ name }) => name));
    const pipelines = (await loadPipelines(root, "pipelines")).filter(({ name }) => !names.has(name));
    const kestrel = await boot({
      config,
      modules: await loadModules(root, config),
      pipelines: [...pipelines, ...own],
      root,
    });
    booted.push({ kestrel, dataDir });
    return kestrel;
  };
  const found = (kestrel: Kestrel) =>
    kestrel.warnings.flatMap((warning) =>
      "check" in warning && String(warning.check).startsWith("corrections-") ? [warning] : [],
    );

  it("all answer what was corrected", async () => {
    const kestrel = await bootWith();
    const manifest = kestrel.describe();
    const correcting = manifest.pipelines
      .filter(({ steps }) => steps.some(({ description }) => description.writes.includes(NOTES_CORRECTIONS)))
      .map(({ name }) => name);
    expect(correcting.sort()).toEqual([
      "createMediaFolder",
      "createNews",
      "createPage",
      "createUser",
      "labelPageRevision",
      "renameMediaFolder",
      "restorePageRevision",
      "setRedirects",
      "setSettings",
      "updateMedia",
      "updateNews",
      "updatePage",
      "updateUser",
      "uploadMedia",
    ]);
    expect(unmergedCorrections(manifest)).toEqual([]);
    expect(found(kestrel)).toEqual([]);
  });

  it("are named at boot when a site leaves the answer out, once each", async () => {
    const kestrel = await bootWith(
      definePipeline({
        name: "setRedirects",
        steps: [
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:redirects.write",
          "redirects.validate",
          "delivery.deliveredPaths",
          "redirects.export",
        ],
      }),
      definePipeline({
        name: "createUser",
        steps: [
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:users.manage",
          "authz.validateRoles:roles",
          "authn.createUser",
          "content.get:redirects",
        ],
      }),
    );
    expect(
      found(kestrel).map(({ check, pipeline, message }) => [check, pipeline, message.slice(0, message.indexOf(","))]),
    ).toEqual([
      ["corrections-not-answered", "createUser", 'pipeline "createUser" runs authn.createUser'],
      ["corrections-not-answered", "setRedirects", 'pipeline "setRedirects" runs redirects.validate'],
    ]);
  });

  it("are named at boot for a transition and a plain write too, whose modules look after them", async () => {
    const kestrel = await bootWith(
      definePipeline({
        name: "transitionNewsPublish",
        steps: [
          "authn.requireUser",
          "authz.requireRole",
          "authz.require:news.publish",
          { atomic: ["workflow.apply:news?transition=publish", "revisions.record:news"] },
          "events.emit:news.updated",
          "events.relay",
          "content.get:news",
        ],
      }),
      definePipeline({
        name: "keepNote",
        steps: ["authn.requireUser", "authz.requireRole", "persistence.createOne:notes", "content.get:redirects"],
      }),
    );
    expect(
      found(kestrel)
        .map(({ check, pipeline, message }) => [check, pipeline, message.slice(0, message.indexOf(","))])
        .sort(),
    ).toEqual([
      ["corrections-not-answered", "keepNote", 'pipeline "keepNote" runs persistence.createOne:notes'],
      [
        "corrections-not-answered",
        "transitionNewsPublish",
        'pipeline "transitionNewsPublish" runs workflow.apply:news?transition=publish',
      ],
    ]);
  });
});
