import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { boot, type Kestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KestrelConfigInput } from "@michaelthielemann/kestrel/defineConfig";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { loadConfig, loadModules, loadPipelines } from "@michaelthielemann/kestrel/load";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const root = dirname(fileURLToPath(import.meta.url));

interface Answer {
  status: number;
  json: Record<string, unknown>;
}

async function send(base: string, token: string, method: string, path: string, json?: unknown): Promise<Answer> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  return { status: response.status, json: boundaryCast<Record<string, unknown>>(await response.json(), "json") };
}

async function booted(
  dataDir: string,
  { workflow, more = [], logger }: { workflow?: unknown; more?: PipelineDefinition[]; logger?: Logger } = {},
): Promise<Kestrel> {
  const loaded = await loadConfig(join(root, "kestrel.config.ts"));
  const config: KestrelConfigInput = {
    ...loaded,
    http: { ...boundaryCast<Record<string, unknown>>(loaded.http, "host"), port: 0, host: "127.0.0.1" },
    triggers: [
      ...loaded.triggers,
      ...more.map(({ name }) => ({ http: `POST /admin/news/:id/${name}`, pipeline: name })),
    ],
    modules: loaded.modules.map((m) => {
      const own = boundaryCast<Record<string, unknown>>(m.config, "host");
      if (m.use === "@michaelthielemann/kestrel-persistence-sqlite")
        return { ...m, config: { ...own, file: ":memory:" } };
      if (m.use === "@michaelthielemann/kestrel-replication-sqlite")
        return { ...m, config: { ...own, file: join(dataDir, "replication.db") } };
      if (m.use === "@michaelthielemann/kestrel-blobstore-filesystem")
        return { ...m, config: { ...own, root: join(dataDir, "blobs") } };
      return workflow !== undefined && m.use === "@michaelthielemann/kestrel-workflow-default"
        ? { ...m, config: workflow }
        : m;
    }),
  };
  return boot({
    config,
    modules: await loadModules(root, config),
    pipelines: [...(await loadPipelines(root, "pipelines")), ...more],
    root,
    validateOutput: true,
    ...(logger === undefined ? {} : { logger }),
  });
}

describe("examples/minimal: news with a publish workflow", () => {
  let kestrel: Kestrel | undefined;
  let dataDir = "";
  let base = "";
  let admin = "";
  let editor = "";
  let editorId = "";

  const request = (token: string, method: string, path: string, json?: unknown): Promise<Answer> =>
    send(base, token, method, path, json);
  const saved = async (
    token: string,
    method: string,
    path: string,
    json?: unknown,
  ): Promise<Record<string, unknown>> => {
    const answer = await request(token, method, path, json);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.json)}`).toBe(200);
    return answer.json;
  };
  const login = async (username: string, password: string): Promise<string> =>
    String((await saved("", "POST", "/login", { username, password })).token);

  beforeAll(async () => {
    dataDir = tempDir("kestrel-minimal-workflow-");
    kestrel = await booted(dataDir);
    const started = await kestrel.start();
    base = `http://127.0.0.1:${started.http?.port ?? 0}`;
    admin = await login("admin", "kestrel-demo");
    editorId = String(
      (
        await saved(admin, "POST", "/users", {
          username: "edda",
          password: "a-long-enough-password",
          roles: ["editor"],
        })
      ).id,
    );
    editor = await login("edda", "a-long-enough-password");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    await kestrel?.stop();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("refuses publishing to an editor without news.publish and publishes for the admin", async () => {
    const news = await saved(editor, "POST", "/admin/news", { title: "Opening hours", status: "draft", locale: "de" });
    const id = String(news.id);
    expect((await request(editor, "POST", `/admin/news/${id}/transitions/publish?locale=de`, {})).status).toBe(403);
    expect((await request(editor, "PATCH", `/admin/news/${id}`, { locale: "de", status: "published" })).status).toBe(
      409,
    );
    const published = await saved(admin, "POST", `/admin/news/${id}/transitions/publish?locale=de`, {});
    expect(published).toMatchObject({
      status: "published",
      _workflow: { transition: "publish", from: "draft", to: "published", actor: { name: "admin" } },
    });
    expect(await saved(editor, "GET", `/admin/news/${id}/workflow?locale=de`)).toMatchObject({
      state: "published",
      options: [{ transition: "unpublish" }],
    });
    expect((await saved(editor, "GET", `/admin/news/${id}/workflow/history?locale=de`)).total).toBe(1);
    expect((await request(editor, "DELETE", `/admin/news/${id}/translations/de`)).status).toBe(409);
    await saved(admin, "POST", `/admin/news/${id}/transitions/unpublish?locale=de`, {});
    expect(await saved(editor, "DELETE", `/admin/news/${id}`)).toMatchObject({ ok: true });
    expect((await saved(editor, "GET", `/admin/news/${id}/workflow/history?locale=de`)).total).toBe(0);
  });

  it("refuses a comment for a transition that takes none, and says so in the description of its route", async () => {
    const { id } = await saved(admin, "POST", "/admin/news", {
      title: "Without a word",
      status: "draft",
      locale: "de",
    });
    const publish = `/admin/news/${String(id)}/transitions/publish?locale=de`;
    expect(await request(admin, "POST", publish, { comment: "At last" })).toMatchObject({
      status: 400,
      json: {
        code: "VALIDATION",
        details: { reason: "comment-not-taken", transition: "publish" },
        error: 'workflow/default: "publish" of "news" takes no comment, and one was sent',
      },
    });
    expect(await saved(admin, "GET", `/admin/news/${String(id)}/workflow?locale=de`)).toMatchObject({ state: "draft" });
    expect(await saved(admin, "POST", publish, { comment: "" })).toMatchObject({ _workflow: { comment: null } });
    const step = kestrel
      ?.describe()
      .pipelines.flatMap(({ steps }) => steps)
      .find(({ spec }) => spec === "workflow.apply:news?transition=publish");
    expect(step?.description?.input).toMatchObject({
      properties: { comment: { description: "The transition takes none: one that is sent and not empty is refused" } },
    });
  });

  it("plans a transition inside an atomic group", () => {
    expect(
      kestrel?.warnings.filter((warning) => "check" in warning && warning.check === "schedule-outside-atomic-group"),
    ).toEqual([]);
  });

  it("runs a planned unpublish at its time from the cron pipeline", async () => {
    const news = await saved(admin, "POST", "/admin/news", { title: "Summer break", status: "draft", locale: "de" });
    const id = String(news.id);
    await saved(admin, "POST", `/admin/news/${id}/transitions/publish?locale=de`, {});
    const at = Date.now() + 60_000;
    expect(
      await saved(admin, "PUT", `/admin/news/${id}/transitions/unpublish/schedule?locale=de`, { at }),
    ).toMatchObject({ transition: "unpublish", at, state: "pending" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at + 1_000);
    const due = await kestrel?.run("emitDueTransitions", { trigger: { kind: "cron", name: "emitDueTransitions" } });
    expect(due?.result).toMatchObject({ late: 0, failed: [] });
    vi.useRealTimers();
    const status = await saved(editor, "GET", `/admin/news/${id}/workflow?locale=de`);
    expect(status).toMatchObject({ state: "draft", schedules: [] });
    const history = boundaryCast<{ items: { transition: string; actor: unknown; scheduledBy: unknown }[] }>(
      await saved(editor, "GET", `/admin/news/${id}/workflow/history?locale=de`),
      "json",
    );
    expect(history.items[0]).toMatchObject({
      transition: "unpublish",
      actor: { id: null, name: "schedule" },
      scheduledBy: { name: "admin" },
    });
  });

  it("tells the person who planned a publish once that it was missed", async () => {
    const id = String(
      (await saved(admin, "POST", "/admin/news", { title: "Market day", status: "draft", locale: "de" })).id,
    );
    const at = Date.now() + 60_000;
    await saved(admin, "PUT", `/admin/news/${id}/transitions/publish/schedule?locale=de`, { at });
    await saved(admin, "POST", `/admin/news/${id}/transitions/publish?locale=de`, {});
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at + 1_000);
    const cron = () => kestrel?.run("emitDueTransitions", { trigger: { kind: "cron", name: "emitDueTransitions" } });
    expect((await cron())?.result).toMatchObject({ emitted: 1, missed: { emitted: 1, failed: [] } });
    expect((await cron())?.result).toMatchObject({ emitted: 0, missed: { emitted: 0, failed: [] } });
    vi.useRealTimers();
    const missed = async (token: string) =>
      boundaryCast<{ items: { type: string; params: unknown }[] }>(
        await saved(token, "GET", "/admin/inbox"),
        "json",
      ).items.filter((item) => item.type === "workflow.missed");
    expect((await missed(admin)).map(({ params }) => params)).toEqual([
      { collection: "news", id, locale: "de", transition: "publish", plannedAt: at, "blocked.code": "state" },
    ]);
    expect(await missed(editor)).toEqual([]);
  });

  it("anonymises a deleted publisher in the history, and the retry route moves what is left to a verified account", async () => {
    const pia = String(
      (await saved(admin, "POST", "/users", { username: "pia", password: "a-long-enough-password", roles: ["admin"] }))
        .id,
    );
    const token = await login("pia", "a-long-enough-password");
    const id = String(
      (await saved(token, "POST", "/admin/news", { title: "Festival", status: "draft", locale: "de" })).id,
    );
    await saved(token, "POST", `/admin/news/${id}/transitions/publish?locale=de`, {});
    await saved(admin, "DELETE", `/users/${pia}`);
    const history = boundaryCast<{ items: { actor: unknown }[] }>(
      await saved(editor, "GET", `/admin/news/${id}/workflow/history?locale=de`),
      "json",
    );
    expect(history.items[0]?.actor).toEqual({ id: null, name: null });
    expect(
      (await request(editor, "POST", `/admin/users/${pia}/workflow/reassign`, { reassignTo: editorId })).status,
    ).toBe(403);
    expect(
      (await request(admin, "POST", `/admin/users/${editorId}/workflow/reassign`, { reassignTo: null })).status,
    ).toBe(409);
    expect(await saved(admin, "POST", `/admin/users/${pia}/workflow/reassign`, { reassignTo: editorId })).toMatchObject(
      { from: pia, to: { id: editorId, name: "edda" }, workflow: 0 },
    );
  });
});

describe("examples/minimal: a pipeline that shows news and takes them back on one body", () => {
  const TWICE = definePipeline({
    name: "showNewsOnce",
    steps: [
      "authn.requireUser",
      "authz.requireRole",
      "authz.require:news.publish",
      { atomic: ["workflow.apply:news?transition=show", "revisions.record:news"] },
      { atomic: ["workflow.apply:news?transition=unpublish", "revisions.record:news"] },
      "events.emit:news.updated",
      "events.relay",
    ],
  });
  const plain = { permission: "news.publish", schedulable: true };
  const workflow = (comment: string): unknown => ({
    collections: {
      news: {
        template: "default",
        transitions: {
          publish: { from: "draft", to: "published", ...plain },
          unpublish: { from: "published", to: "draft", ...plain },
          show: { from: "draft", to: "published", permission: "news.publish", comment },
        },
      },
    },
  });
  const dirs: string[] = [];
  const dataDir = (): string => {
    dirs.push(tempDir("kestrel-minimal-comments-"));
    return dirs.at(-1) ?? "";
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("is refused at boot when the first transition needs a comment and the second takes none", async () => {
    await expect(booted(dataDir(), { workflow: workflow("required"), more: [TWICE] })).rejects.toThrow(
      'pipeline "showNewsOnce" runs workflow.apply:news?transition=show, which needs a comment, and workflow.apply:news?transition=unpublish, which takes none, on the same body, so it refuses every request; set comment to "optional" for "unpublish" in the workflow of "news"',
    );
  });

  it("is warned of when the first one takes a comment, which leaves the first one stored and the second one refused", async () => {
    const warned: unknown[] = [];
    const kestrel = await booted(dataDir(), {
      workflow: workflow("optional"),
      more: [TWICE],
      logger: { ...silentLogger, warn: (_message, data) => warned.push(data) },
    });
    try {
      expect(warned).toContainEqual(
        expect.objectContaining({ check: "comment-taken-by-some", pipeline: "showNewsOnce" }),
      );
      const base = `http://127.0.0.1:${(await kestrel.start()).http?.port ?? 0}`;
      const token = String(
        (await send(base, "", "POST", "/login", { username: "admin", password: "kestrel-demo" })).json.token,
      );
      const path = `/admin/news/${String((await send(base, token, "POST", "/admin/news", { title: "One day", status: "draft", locale: "de" })).json.id)}`;
      expect(await send(base, token, "POST", `${path}/showNewsOnce?locale=de`, { comment: "For a day" })).toMatchObject(
        { status: 400, json: { details: { reason: "comment-not-taken", transition: "unpublish" } } },
      );
      expect((await send(base, token, "GET", `${path}/workflow?locale=de`)).json).toMatchObject({ state: "published" });
    } finally {
      await kestrel.stop();
    }
  });
});
