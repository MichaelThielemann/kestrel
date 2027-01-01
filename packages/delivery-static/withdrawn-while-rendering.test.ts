import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { customFailure, err, ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import {
  createDeliveryStatic,
  OUTPUT_STALE,
  STATUS,
  type Delivery,
  type OutputTarget,
  type StatusRow,
} from "./impl.ts";
import { configSchema } from "./module.ts";

const fields: ContentModel["types"][string]["fields"] = {
  slug: { type: "slug", required: true, unique: true },
  title: { type: "text" },
  status: { type: "enum", options: ["draft", "published"] },
};
const model: ContentModel = { types: { pages: { kind: "multi", fields }, posts: { kind: "multi", fields } } };
const FILE = "site/a/index.html";
const PAGE = "<main>Page</main>";
const MINUTE = 60_000;
const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

function signal() {
  let give = (): void => {};
  const given = new Promise<void>((resolve) => (give = resolve));
  return { given, give: () => give() };
}

type Moment = "before the call" | "before its answer";
interface Stop {
  call: number | string;
  moment: Moment;
}
const MOMENTS: readonly Moment[] = ["before the call", "before its answer"];
const CALLS = new Set<PropertyKey>([
  "createOne",
  "createMany",
  "updateOne",
  "updateMany",
  "deleteOne",
  "deleteMany",
  "findOne",
  "findMany",
  "count",
  "put",
  "get",
  "remove",
  "list",
]);

function stoppable(db: Persistence, blobs: Blobstore) {
  let at: Stop | null = null;
  let calls = 0;
  let stopped = signal();
  let resumed = signal();
  const watched = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(from, name) {
        const member: unknown = Reflect.get(from, name);
        if (typeof member !== "function" || !CALLS.has(name)) return member;
        return async (...args: unknown[]): Promise<unknown> => {
          calls += 1;
          const moment = at !== null && (calls === at.call || name === at.call) ? at.moment : null;
          if (moment === "before the call") {
            stopped.give();
            await resumed.given;
          }
          const answer: unknown = await Reflect.apply(member, from, args);
          if (moment === "before its answer") {
            stopped.give();
            await resumed.given;
          }
          return answer;
        };
      },
    });
  return {
    db: watched(db),
    blobs: watched(blobs),
    calls: () => calls,
    arm(next: Stop | null) {
      at = next;
      calls = 0;
      stopped = signal();
      resumed = signal();
      return { stopped: stopped.given, resume: resumed.give };
    },
  };
}

async function setUp(options: { shared?: boolean } = {}) {
  const flags = { renderFails: false, refuses: false };
  const clock = { offset: 0 };
  const now = (): number => Date.now() + clock.offset;
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  const removeBlob = blobs.remove.bind(blobs);
  blobs.remove = async (key) => (flags.refuses ? Promise.reject(new Error("store down")) : removeBlob(key));
  const content = await createContentDefault(model, db, now);
  const jobs: OutputTarget[] = [];
  const renderer: Renderer = {
    formats: () => ["html"],
    render: async ({ document }) =>
      flags.renderFails
        ? err(customFailure("RENDER_FAILED", 502, "no"))
        : ok({
            kind: "rendered",
            data: `<main>${String(document.title)}</main>`,
            contentType: "text/html",
            extension: "html",
          }),
  };
  const start = async (types: string[] = ["pages"]) => {
    const stores = stoppable(db, blobs);
    const delivery = await createDeliveryStatic(
      configSchema.parse({
        types: Object.fromEntries(types.map((type) => [type, {}])),
        prefix: "site/",
        robots: { policy: "allow" },
        dependencies: { render: "events" },
        orphanScanSeconds: null,
      }),
      {
        content,
        site: createSiteDefault(content),
        renderer,
        blobs: stores.blobs,
        db: stores.db,
        sharedStore: options.shared === true,
        logger: silentLogger,
        events: {
          async emit(name, data) {
            if (name === OUTPUT_STALE)
              jobs.push({ type: String(data.type), docId: String(data.docId), locale: String(data.locale) });
          },
          on: () => () => {},
        },
      },
      now,
    );
    instances.push(delivery);
    return { delivery, stores };
  };
  const create = async (title: string, type = "pages", slug = "a"): Promise<string> =>
    expectOk(await content.create(type, { slug, title, status: "published" })).id;
  const file = async (key = FILE): Promise<string | null> => {
    const stored = expectOk(await blobs.get(key));
    return stored === null ? null : new TextDecoder().decode(stored);
  };
  const row = async (docId: string): Promise<StatusRow | null> =>
    expectOk(await db.findOne<StatusRow>(STATUS, { docId }));
  const work = async (by: Delivery): Promise<void> => {
    for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) expectOk(await by.republishOutput(job));
  };
  const recover = async (by: Delivery, passes: number): Promise<void> => {
    for (let pass = 0; pass < passes; pass++) {
      clock.offset += 10 * MINUTE;
      expectOk(await by.resumeStale());
      await work(by);
    }
  };
  const remove = async (by: Delivery, id: string): Promise<void> => {
    expectOk(await content.remove("pages", id));
    expectOk(await by.unpublish("pages", id));
  };
  const restore = async (id: string): Promise<void> =>
    void expectOk(
      await content.restoreEntry(
        { type: "pages", documentId: id, kind: "document", locale: null },
        { slug: "a", title: "Page", status: "published" },
      ),
    );
  const publish = async (by: Delivery, id: string): Promise<void> => void expectOk(await by.publish("pages", id));
  const withdraw = async (by: Delivery, id: string): Promise<void> => {
    expectOk(await content.update("pages", id, { status: "draft" }));
    await publish(by, id);
  };
  const files = async (): Promise<Record<string, string | null>> => {
    const pages = expectOk(await blobs.list("site/")).filter(({ key }) => key.endsWith("index.html"));
    return Object.fromEntries(await Promise.all(pages.map(async ({ key }) => [key, await file(key)] as const)));
  };
  const rename = async (id: string, slug: string): Promise<void> =>
    void expectOk(await content.update("pages", id, { slug }));
  return {
    flags,
    files,
    rename,
    db,
    blobs,
    content,
    jobs,
    start,
    create,
    file,
    row,
    work,
    recover,
    remove,
    restore,
    publish,
    withdraw,
  };
}

type Site = Awaited<ReturnType<typeof setUp>>;
type Change = (s: Site, by: Delivery, id: string) => Promise<void>;

const RENDERS: Record<string, Change> = {
  "the first render": async () => {},
  "a render of a live page": (s, by, id) => s.publish(by, id),
  "a render after a deletion and a restore": async (s, by, id) => {
    await s.publish(by, id);
    await s.remove(by, id);
    await s.restore(id);
  },
};

const sweep = async (s: Site, by: Delivery, id: string): Promise<void> => {
  await s.recover(by, 3);
  expect(await s.row(id)).toBeNull();
};

const MEANWHILE: Record<string, { change: Change; file: string | null }> = {
  "the page is deleted": { change: (s, by, id) => s.remove(by, id), file: null },
  "the page is deleted and its status row is swept": {
    change: async (s, by, id) => {
      await s.remove(by, id);
      await sweep(s, by, id);
    },
    file: null,
  },
  "the page is set to draft": { change: (s, by, id) => s.withdraw(by, id), file: null },
  "the page is deleted, swept, restored and deleted again": {
    change: async (s, by, id) => {
      await s.remove(by, id);
      await sweep(s, by, id);
      await s.restore(id);
      await s.remove(by, id);
    },
    file: null,
  },
  "the page is deleted, swept and restored as a draft": {
    change: async (s, by, id) => {
      await s.remove(by, id);
      await sweep(s, by, id);
      await s.restore(id);
      await s.withdraw(by, id);
    },
    file: null,
  },
  "the page is deleted and another page takes its address": {
    change: async (s, by, id) => {
      await s.remove(by, id);
      await s.publish(by, await s.create("Successor"));
    },
    file: "<main>Successor</main>",
  },
  "the page is deleted, restored and published": {
    change: async (s, by, id) => {
      await s.remove(by, id);
      await s.restore(id);
      await s.publish(by, id);
    },
    file: PAGE,
  },
  "the page is deleted, swept, restored and published": {
    change: async (s, by, id) => {
      await s.remove(by, id);
      await sweep(s, by, id);
      await s.restore(id);
      await s.publish(by, id);
    },
    file: PAGE,
  },
  "a recovery pass runs": { change: (s, by) => s.recover(by, 1), file: PAGE },
};

async function stopRender(render: string, meanwhile: string, at: Stop | null, processes: number, ends: boolean) {
  const s = await setUp();
  const first = await s.start();
  const id = await s.create("Page");
  await RENDERS[render]!(s, first.delivery, id);
  const other = processes === 1 ? first : await s.start();
  const gate = first.stores.arm(at);
  const late = first.delivery.publish("pages", id);
  await Promise.race([late, gate.stopped]);
  const calls = first.stores.calls();
  const { change, file } = MEANWHILE[meanwhile]!;
  await change(s, other.delivery, id);
  if (ends) {
    gate.resume();
    expectOk(await late);
  }
  const wrong: string[] = [];
  const look = async (when: string): Promise<void> => {
    const stored = await s.file();
    if (stored !== file) wrong.push(`${when}: ${stored ?? "no file"}`);
    const state = (await s.row(id))?.state ?? "deleted";
    if ((state === "live") !== (file === PAGE)) wrong.push(`${when}: the status is ${state}`);
  };
  if (ends && file === null) await look("after the render");
  await s.work(other.delivery);
  if (ends) await look("after the renders it asked for");
  await s.recover(other.delivery, 4);
  await look("after the recovery");
  return { calls, wrong };
}

async function everyStop(run: (at: Stop | null) => Promise<{ calls: number; wrong: string[] }>): Promise<string[]> {
  const whole = await run(null);
  expect(whole.wrong).toEqual([]);
  expect(whole.calls).toBeGreaterThan(0);
  const found: string[] = [];
  for (const moment of MOMENTS)
    for (let call = 1; call <= whole.calls; call++)
      for (const one of (await run({ call, moment })).wrong) found.push(`${moment} ${call}: ${one}`);
  return found;
}

describe.each(Object.keys(RENDERS))("delivery/static: %s stopped at every call to a store", (render) => {
  for (const meanwhile of Object.keys(MEANWHILE))
    for (const processes of [1, 2])
      it(`ends right while ${meanwhile}, in ${processes} process(es)`, async () => {
        expect(await everyStop((at) => stopRender(render, meanwhile, at, processes, true))).toEqual([]);
      });

  for (const meanwhile of Object.keys(MEANWHILE).filter((name) => MEANWHILE[name]!.file === null))
    it(`leaves nothing online when its process dies there and ${meanwhile}`, async () => {
      expect(await everyStop((at) => stopRender(render, meanwhile, at, 2, false))).toEqual([]);
    });
});

const WITHDRAWALS: Record<string, Change> = {
  "a deletion": (s, by, id) => s.remove(by, id),
  "a change to draft": (s, by, id) => s.withdraw(by, id),
};

async function stopBoth(render: string, withdrawal: string, renderAt: Stop, at: Stop | null) {
  const s = await setUp();
  const first = await s.start();
  const second = await s.start();
  const id = await s.create("Page");
  await RENDERS[render]!(s, first.delivery, id);
  const rendering = first.stores.arm(renderAt);
  const late = first.delivery.publish("pages", id);
  await Promise.race([late, rendering.stopped]);
  const withdrawing = second.stores.arm(at);
  const withdrawn = WITHDRAWALS[withdrawal]!(s, second.delivery, id);
  await Promise.race([withdrawn, withdrawing.stopped]);
  const calls = second.stores.calls();
  rendering.resume();
  expectOk(await late);
  withdrawing.resume();
  await withdrawn;
  const stored = await s.file();
  const state = (await s.row(id))?.state ?? "deleted";
  const wrong = [...(stored === null ? [] : [stored]), ...(state === "live" ? ["the status is live"] : [])];
  return { calls, renderCalls: first.stores.calls(), wrong };
}

describe.each(Object.keys(WITHDRAWALS))("delivery/static: %s stopped at every call to a store", (withdrawal) => {
  it.each(Object.keys(RENDERS))("has the page offline once it succeeds, whenever %s ends", async (render) => {
    const { renderCalls } = await stopBoth(render, withdrawal, { call: 1, moment: "before the call" }, null);
    for (let call = 1; call <= renderCalls; call++)
      expect(
        await everyStop((at) => stopBoth(render, withdrawal, { call, moment: "before the call" }, at)),
        `the render stopped at call ${call}`,
      ).toEqual([]);
  });
});

describe("delivery/static: a first render in a process on another configuration", () => {
  it("leaves nothing online when its type is no longer delivered, wherever it stopped", async () => {
    const run = async (at: Stop | null) => {
      const s = await setUp();
      const before = await s.start(["pages", "posts"]);
      expectOk(await before.delivery.resumeStale());
      const post = await s.create("Post", "posts", "post");
      const gate = before.stores.arm(at);
      const late = before.delivery.publish("posts", post);
      await Promise.race([late, gate.stopped]);
      const calls = before.stores.calls();
      const after = await s.start(["pages"]);
      expectOk(await after.delivery.resumeStale());
      gate.resume();
      expectOk(await late);
      await s.recover(after.delivery, 4);
      const stored = await s.file("site/post/index.html");
      return { calls, wrong: stored === null ? [] : [stored] };
    };
    expect(await everyStop(run)).toEqual([]);
  });

  it("keeps the outputs of a type that is no longer delivered online until the first render of a delivered page ends", async () => {
    const s = await setUp();
    const before = await s.start(["posts"]);
    expectOk(await before.delivery.publish("posts", await s.create("Post", "posts", "post")));
    const page = await s.create("Page");
    const renders = await s.start(["pages"]);
    const other = await s.start(["pages"]);
    const held = renders.stores.arm({ call: "put", moment: "before the call" });
    const late = renders.delivery.publish("pages", page);
    await held.stopped;
    expect((await s.row(page))?.state).toBe("draft");
    expect(expectOk(await other.delivery.resumeStale()).undelivered).toEqual([]);
    expect(await s.file("site/post/index.html")).toBe("<main>Post</main>");
    held.resume();
    expectOk(await late);
    expect(expectOk(await other.delivery.resumeStale()).undelivered).toEqual([{ type: "posts", locale: "", count: 1 }]);
  });
});

describe("delivery/static: a page whose status other writes change every time in between", () => {
  const patchOf = (args: unknown[]): unknown =>
    args[0] === STATUS ? Reflect.get(Object(args[2]), "state") : undefined;

  async function contended() {
    const s = await setUp();
    const { delivery } = await s.start();
    const id = await s.create("Page");
    const other = await s.create("Other", "pages", "other");
    await s.publish(delivery, id);
    const state = { writes: 0 };
    const change = (from: StatusRow["state"]): void => {
      const updateMany = s.db.updateMany.bind(s.db);
      s.db.updateMany = async (...args: Parameters<typeof updateMany>) => {
        const row = await s.row(id);
        if (patchOf(args) === "draft" && args[1].id === row?.id && row?.state === from) {
          state.writes += 1;
          expectOk(await updateMany<StatusRow>(STATUS, { docId: id }, { version: (row.version ?? 0) + 1 }));
        }
        return updateMany(...args);
      };
    };
    return { ...s, delivery, id, other, state, change };
  }

  it("answers TRANSIENT with its reason when a page set to draft is still served after five attempts", async () => {
    const s = await contended();
    expectOk(await s.content.update("pages", s.id, { status: "draft" }));
    s.change("live");
    expect(expectErr(await s.delivery.publish("pages", s.id), "TRANSIENT")).toMatchObject({
      details: { reason: "output-contended" },
      message: expect.stringContaining("while it was being unpublished") as unknown,
    });
    expect(s.state.writes).toBe(5);
    expect((await s.row(s.id))?.staleToken).not.toBeNull();
  });

  it("answers TRANSIENT with its reason when the render of a restored page cannot begin in five attempts", async () => {
    const s = await contended();
    await s.remove(s.delivery, s.id);
    await s.restore(s.id);
    s.change("deleted");
    expect(expectErr(await s.delivery.publish("pages", s.id), "TRANSIENT")).toMatchObject({
      details: { reason: "output-contended" },
      message: expect.stringContaining("while its render began") as unknown,
    });
    expect(s.state.writes).toBe(5);
    expect(await s.file()).toBeNull();
  });

  it("counts as an error of publishAll, which goes on with the other pages", async () => {
    const s = await contended();
    expectOk(await s.content.update("pages", s.id, { status: "draft" }));
    s.change("live");
    expect(expectOk(await s.delivery.publishAll("pages"))).toEqual({ documents: 2, live: 1, errors: 1, withheld: 0 });
    expect(await s.file("site/other/index.html")).toBe("<main>Other</main>");
  });
});

describe("delivery/static: a page whose file another page's render replaced", () => {
  const AT_B = { "site/b/index.html": "<main>Successor</main>" };

  async function replaced(options: { shared?: boolean } = {}) {
    const s = await setUp(options);
    const first = await s.start();
    const second = await s.start();
    const page = await s.create("Page");
    await s.publish(first.delivery, page);
    const upload = first.stores.arm({ call: "put", moment: "before the call" });
    const late = first.delivery.publish("pages", page);
    await upload.stopped;
    await s.remove(second.delivery, page);
    const successor = await s.create("Successor");
    await s.publish(second.delivery, successor);
    const land = async (): Promise<void> => {
      upload.resume();
      expectOk(await late);
    };
    return { ...s, by: second.delivery, successor, land, late, upload, stores: first.stores };
  }

  it.each([false, true])(
    "takes that content with it when it moves before it is rendered again (shared store: %s)",
    async (shared) => {
      const s = await replaced({ shared });
      await s.land();
      expect(await s.file()).toBe(PAGE);
      await s.rename(s.successor, "b");
      await s.publish(s.by, s.successor);
      expect(await s.files()).toEqual(AT_B);
    },
  );

  it.each([false, true])("leaves nothing when its own move was under way (shared store: %s)", async (shared) => {
    const run = async (at: Stop | null) => {
      const s = await replaced({ shared });
      await s.rename(s.successor, "b");
      const third = await s.start();
      const moving = third.stores.arm(at);
      const move = third.delivery.publish("pages", s.successor);
      await Promise.race([move, moving.stopped]);
      const calls = third.stores.calls();
      await s.land();
      moving.resume();
      expectOk(await move);
      await s.work(s.by);
      const stored = JSON.stringify(await s.files());
      return { calls, wrong: stored === JSON.stringify(AT_B) ? [] : [stored] };
    };
    expect(await everyStop(run)).toEqual([]);
  });

  it("takes that content with it when it moves at any moment before the late render ends", async () => {
    const run = async (at: Stop | null) => {
      const s = await replaced();
      const gate = s.stores.arm(at);
      s.upload.resume();
      await Promise.race([s.late, gate.stopped]);
      const calls = s.stores.calls();
      await s.rename(s.successor, "b");
      await s.publish(s.by, s.successor);
      gate.resume();
      expectOk(await s.late);
      await s.work(s.by);
      const stored = JSON.stringify(await s.files());
      return { calls, wrong: stored === JSON.stringify(AT_B) ? [] : [stored] };
    };
    expect(await everyStop(run)).toEqual([]);
  });

  it("goes offline when its next render fails, and comes back with the one after", async () => {
    const s = await replaced();
    await s.land();
    s.flags.renderFails = true;
    expect(expectOk(await s.by.publish("pages", s.successor))).toMatchObject([{ state: "error", path: null }]);
    expect(await s.files()).toEqual({});
    s.flags.renderFails = false;
    await s.publish(s.by, s.successor);
    expect(await s.file()).toBe("<main>Successor</main>");
  });

  it.each(["knows", "does not know"])(
    "takes that content with it when it moves after the other page was deleted, whose row %s what its files held",
    async (knows) => {
      const s = await setUp();
      const first = await s.start();
      const second = await s.start();
      const page = await s.create("Page");
      await s.publish(first.delivery, page);
      const upload = first.stores.arm({ call: "put", moment: "before the call" });
      const late = first.delivery.publish("pages", page);
      await upload.stopped;
      await s.rename(page, "c");
      const successor = await s.create("Successor");
      await s.publish(second.delivery, successor);
      upload.resume();
      expectOk(await late);
      expect(await s.file()).toBe(PAGE);
      if (knows !== "knows")
        expectOk(await s.db.updateMany<StatusRow>(STATUS, { docId: page }, { writtenHashes: null }));
      await s.remove(second.delivery, page);
      await s.rename(successor, "b");
      await s.publish(second.delivery, successor);
      await s.work(second.delivery);
      await s.recover(second.delivery, 4);
      expect(await s.files()).toEqual(AT_B);
    },
  );

  it("leaves nothing at its old address when an older render of its own ended after a newer one", async () => {
    const s = await setUp();
    const first = await s.start();
    const second = await s.start();
    const page = await s.create("Page");
    await s.publish(first.delivery, page);
    const upload = first.stores.arm({ call: "put", moment: "before the call" });
    const late = first.delivery.publish("pages", page);
    await upload.stopped;
    expectOk(await s.content.update("pages", page, { title: "Edited" }));
    await s.publish(second.delivery, page);
    upload.resume();
    expectOk(await late);
    await s.rename(page, "b");
    await s.publish(second.delivery, page);
    await s.work(second.delivery);
    await s.recover(second.delivery, 4);
    expect(await s.files()).toEqual({ "site/b/index.html": "<main>Edited</main>" });
    await s.remove(second.delivery, page);
    expect(await s.files()).toEqual({});
  });

  it("does not keep that content for a moved page whose row does not know what its files held", async () => {
    const s = await replaced();
    await s.rename(s.successor, "b");
    await s.publish(s.by, s.successor);
    const moved = await s.row(s.successor);
    const waiting = (moved?.pendingRemoval ?? []).map(({ path, keys, own, notBefore }) => ({
      path,
      keys,
      own,
      notBefore,
    }));
    expect(waiting).toHaveLength(1);
    expectOk(await s.db.updateMany(STATUS, { docId: s.successor }, { pendingRemoval: waiting }));
    await s.land();
    expect(await s.files()).toEqual(AT_B);
  });
});

describe.each(Object.keys(WITHDRAWALS))("delivery/static: %s while a render hangs after its upload", (withdrawal) => {
  it.each([...Object.keys(RENDERS), "a render at a new address"])(
    "has the page offline once it succeeds, with %s",
    async (render) => {
      const run = async (at: Stop | null) => {
        const s = await setUp();
        const first = await s.start();
        const second = await s.start();
        const id = await s.create("Page");
        if (render in RENDERS) await RENDERS[render]!(s, first.delivery, id);
        else {
          await s.publish(first.delivery, id);
          await s.rename(id, "b");
        }
        const gate = first.stores.arm(at);
        const late = first.delivery.publish("pages", id);
        await Promise.race([late, gate.stopped]);
        const calls = first.stores.calls();
        await WITHDRAWALS[withdrawal]!(s, second.delivery, id);
        const stored = Object.keys(await s.files());
        gate.resume();
        expectOk(await late);
        return { calls, wrong: [...stored, ...Object.keys(await s.files())] };
      };
      expect(await everyStop(run)).toEqual([]);
    },
  );
});

describe("delivery/static: a deleted page whose file the store refused to delete", () => {
  it("is taken offline when it is restored as a draft and published", async () => {
    const s = await setUp();
    const { delivery } = await s.start();
    const id = await s.create("Page");
    await s.publish(delivery, id);
    s.flags.refuses = true;
    await s.remove(delivery, id);
    await s.restore(id);
    expectOk(await s.content.update("pages", id, { status: "draft" }));
    expect(expectOk(await delivery.publish("pages", id))).toMatchObject([{ state: "error", path: "/a" }]);
    s.flags.refuses = false;
    expect(expectOk(await delivery.publish("pages", id))).toEqual([]);
    expect(await s.files()).toEqual({});
  });
});
