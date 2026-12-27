import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boot, checkBoot, type BootInput, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { createRedirects, type DeliveredPaths, type ListedAutoRedirect, type Move } from "./impl.ts";
import module from "./module.ts";

const CONFIG = {
  type: "redirects",
  field: "rules",
  prefix: "",
  key: "redirects.json",
  reservedPaths: [],
  waitForDelivery: true,
};
const unused = () => Promise.reject(new Error("not needed"));
const moved = (id: string, from: string | null, to: string, seq: number): Move => ({
  type: "pages",
  id,
  locale: "de",
  from,
  to,
  seq,
});

function contentWith(rules: unknown): Content {
  return {
    model: () => ({ types: {} }),
    validate: () => ({ ok: true as const, data: {} }),
    get: async () => ok({ id: "redirects", createdAt: 1, updatedAt: 1, rules }),
    list: unused,
    create: unused,
    set: unused,
    update: unused,
    remove: unused,
    removeTranslation: unused,
  };
}

function memoryBlobs(): Blobstore & { writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    put: async (_key, data) => {
      writes.push(new TextDecoder().decode(data));
      return ok();
    },
    get: async () => ok(writes.length === 0 ? null : new TextEncoder().encode(writes.at(-1))),
    remove: async () => ok(),
    move: async () => ok(),
    list: async () => ok([]),
  };
}

async function domain(
  rules: unknown = [],
  logger: Logger = silentLogger,
  config: { reservedPaths?: string[]; waitForDelivery?: boolean } = {},
) {
  const blobs = memoryBlobs();
  const redirects = await createRedirects(
    { ...CONFIG, ...config },
    { content: contentWith(rules), blobs, db: createFakePersistence(), logger },
  );
  const served = new Map<string, string | null>();
  const asked: number[] = [];
  const delivered: DeliveredPaths = async (documents) => {
    asked.push(documents.length);
    return ok(
      documents.map(({ type, docId }) =>
        type === "pages" ? { delivered: true, path: served.get(docId) ?? null } : { delivered: false },
      ),
    );
  };
  const listed = () => blobs.writes.map((text) => [...text.matchAll(/"from":"([^"]*)"/g)].map(([, from]) => from));
  const ways = async () => expectOk(await redirects.render(delivered)).map(({ from, target }) => `${from} ${target}`);
  return { redirects, blobs, served, asked, delivered, listed, ways };
}

describe("redirects/default: waitForDelivery", () => {
  it("leaves an automatic redirect out until its page is served at the target, and keeps the rules of editors", async () => {
    const { redirects, served, delivered, listed } = await domain([{ from: "/kept", to: "/anywhere" }]);
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1), moved("p2", "/c", "/d", 2)]));
    served.set("p1", "/a");
    expect(expectOk(await redirects.isCurrent("one", delivered))).toBe(false);
    expect(expectOk(await redirects.export("one", delivered))).toMatchObject({ rules: 1 });
    expect(expectOk(await redirects.render(delivered)).map(({ from }) => from)).toEqual(["/kept"]);
    expect(expectOk(await redirects.isCurrent("two", delivered))).toBe(true);

    served.set("p1", "/b");
    expect(expectOk(await redirects.isCurrent("three", delivered))).toBe(false);
    expectOk(await redirects.export("three", delivered));
    served.set("p2", "/d");
    expectOk(await redirects.export("four", delivered));
    expect(listed()).toEqual([["/kept"], ["/kept", "/a"], ["/kept", "/a", "/c"]]);
  });

  it("leads every earlier address to the one the page is served at while a later one is not delivered", async () => {
    const { redirects, served, ways } = await domain();
    expectOk(
      await redirects.recordMoves([moved("p1", "/a", "/b", 1), moved("p1", "/b", "/c", 2), moved("p1", "/c", "/d", 3)]),
    );
    expect(await ways()).toEqual([]);
    served.set("p1", "/b");
    expect(await ways()).toEqual(["/a /b", "/c /b"]);
    served.set("p1", "/d");
    expect(await ways()).toEqual(["/a /d", "/b /d", "/c /d"]);
  });

  it("leads to no address that is redirected itself, so two pages that swapped theirs do not point at each other", async () => {
    const { redirects, served, ways } = await domain([{ from: "/ruled", to: "/anywhere" }]);
    expectOk(
      await redirects.recordMoves([
        moved("p2", "/b", "/e", 1),
        moved("p1", "/a", "/b", 2),
        moved("p2", "/e", "/a", 3),
        moved("p1", "/b", "/f", 4),
        moved("p2", "/a", "/g", 5),
        moved("p3", "/h", "/ruled", 6),
        moved("p3", "/ruled", "/i", 7),
      ]),
    );
    served.set("p1", "/a").set("p2", "/b").set("p3", "/ruled");
    expect(await ways()).toEqual(["/ruled /anywhere"]);
    served.set("p1", "/f");
    expect(await ways()).toEqual(["/ruled /anywhere", "/b /f"]);
  });

  it("publishes a redirect to a page of a type that is not delivered at once", async () => {
    const { redirects, delivered, listed } = await domain();
    expectOk(await redirects.recordMoves([{ ...moved("n1", "/a", "/b", 1), type: "news" }]));
    expectOk(await redirects.export("one", delivered));
    expect(listed()).toEqual([["/a"]]);
  });

  it("answers lookups at once", async () => {
    const { redirects } = await domain();
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    expect(expectOk(await redirects.lookup("/a"))).toEqual({ to: "/b", status: 301 });
  });

  it("lists why a redirect waits, and where one leads whose page is served at an earlier address", async () => {
    const { redirects, served, delivered } = await domain();
    const listed = async () =>
      expectOk(await redirects.listAuto(delivered)).map(({ from, to, waiting, leadsTo }) => ({
        from,
        to,
        ...(waiting === undefined ? {} : { waiting }),
        ...(leadsTo === undefined ? {} : { leadsTo }),
      }));
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1), moved("p1", "/b", "/c", 2)]));
    expect(await listed()).toEqual([
      { from: "/a", to: "/c", waiting: "not-delivered" },
      { from: "/b", to: "/c", waiting: "not-delivered" },
    ]);
    served.set("p1", "/a");
    expect(await listed()).toEqual([
      { from: "/a", to: "/c", waiting: "still-answered" },
      { from: "/b", to: "/c", leadsTo: "/a" },
    ]);
    served.set("p1", "/b");
    expect(await listed()).toEqual([
      { from: "/a", to: "/c", leadsTo: "/b" },
      { from: "/b", to: "/c", waiting: "still-answered" },
    ]);
    served.set("p1", "/c");
    expect(await listed()).toEqual([
      { from: "/a", to: "/c" },
      { from: "/b", to: "/c" },
    ]);
  });

  it("lists that a redirect waits whose page is served at an address another one leads away from", async () => {
    const { redirects, served, delivered, ways } = await domain();
    expectOk(
      await redirects.recordMoves([moved("p1", "/a", "/b", 1), moved("p1", "/b", "/c", 2), moved("p2", "/b", "/d", 3)]),
    );
    served.set("p1", "/b").set("p2", "/d");
    expect(expectOk(await redirects.listAuto(delivered))).toEqual([
      { from: "/a", to: "/c", type: "pages", docId: "p1", locale: "de", seq: 1, waiting: "target-redirected" },
      { from: "/b", to: "/d", type: "pages", docId: "p2", locale: "de", seq: 3 },
    ]);
    expect(await ways()).toEqual(["/b /d"]);
  });

  it("lists every redirect as in effect when the setting is off, whatever a step in front knows", async () => {
    const redirects = await createRedirects(
      { ...CONFIG, waitForDelivery: false },
      { content: contentWith([]), blobs: memoryBlobs(), db: createFakePersistence(), logger: silentLogger },
    );
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    const nowhere: DeliveredPaths = async (documents) => ok(documents.map(() => ({ delivered: true, path: null })));
    for (const delivered of [undefined, nowhere])
      expect(expectOk(await redirects.listAuto(delivered))).toEqual([
        { from: "/a", to: "/b", type: "pages", docId: "p1", locale: "de", seq: 1 },
      ]);
  });

  it("does not list the redirects when the delivery cannot say where the pages are", async () => {
    const { redirects } = await domain();
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    const cause = failure("TRANSIENT", "the disk does not answer");
    expect(expectErr(await redirects.listAuto(async () => err(cause)), "TRANSIENT")).toMatchObject({
      message:
        "redirects/default: could not find out which automatic redirects lead to a delivered page, so they are not listed: the disk does not answer",
      cause,
      hint: "look up the cause in the error of the delivery, then load the list again",
    });
    await expect(redirects.listAuto()).rejects.toThrow(
      "redirects/default: waitForDelivery is on, but no step in front of this one wrote deliveredPaths in this run, so the automatic redirects are not listed",
    );
  });

  it("asks in parts of at most 200 and logs the waiting redirects in one line", async () => {
    const lines: Array<[string, unknown]> = [];
    const { redirects, asked, served, delivered, blobs } = await domain([], {
      step() {},
      info: (message, data) => void lines.push([message, data]),
      error() {},
    });
    expectOk(
      await redirects.recordMoves(
        Array.from({ length: 450 }, (_, i) => moved(`p${i}`, `/old-${i}`, `/new-${i}`, i + 1)),
      ),
    );
    for (let i = 0; i < 400; i++) served.set(`p${i}`, `/new-${i}`);
    expect(expectOk(await redirects.export("one", delivered))).toMatchObject({ rules: 400 });
    expect(asked).toEqual([200, 200, 50]);
    expect(blobs.writes).toHaveLength(1);
    expect(lines).toEqual([
      [
        "redirects/default: 50 automatic redirect(s) wait, because the delivery does not serve their pages at the new address yet",
        {
          count: 50,
          redirects: Array.from({ length: 20 }, (_, i) => ({ from: `/old-${400 + i}`, to: `/new-${400 + i}` })),
        },
      ],
    ]);
  });

  it("writes and answers nothing when the delivery cannot say where the pages are", async () => {
    const { redirects, blobs } = await domain();
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    const cause = failure("TRANSIENT", "the disk does not answer");
    const silent: DeliveredPaths = async () => err(cause);
    const refused = [
      expectErr(await redirects.export("one", silent), "TRANSIENT"),
      expectErr(await redirects.isCurrent("one", silent), "TRANSIENT"),
      expectErr(await redirects.render(silent), "TRANSIENT"),
    ];
    for (const error of refused) {
      expect(error).toMatchObject({
        message:
          "redirects/default: could not find out which automatic redirects lead to a delivered page, so redirects.json is neither written nor answered: the disk does not answer",
        cause,
        hint: "look up the cause in the error of the delivery; the next run writes the list",
      });
    }
    expect(blobs.writes).toEqual([]);
    await expect(redirects.export("one")).rejects.toThrow(
      "waitForDelivery is on, but no step in front of this one wrote deliveredPaths in this run",
    );
  });
});

describe("redirects/default: automatic redirects the published list never holds", () => {
  const RULES = [
    { from: "/shop/*", to: "/store" },
    { from: "/news", to: "/blog" },
  ];
  const MOVES = [
    moved("p1", "/a*b", "/one", 1),
    moved("p2", "/admin/x", "/two", 2),
    moved("p3", "/shop/old", "/three", 3),
    moved("p4", "/four-old", "/news", 4),
    moved("p5", "/five-old", "/five", 5),
  ];
  const EXPECTED = [
    { from: "/a*b", to: "/one", leftOut: "wildcard" },
    { from: "/admin/x", to: "/two", leftOut: "reserved-path" },
    { from: "/five-old", to: "/five" },
    { from: "/four-old", to: "/news", leftOut: "rule-on-to", rule: "/news" },
    { from: "/shop/old", to: "/three", leftOut: "rule-on-from", rule: "/shop/*" },
  ];
  const brief = (listed: readonly ListedAutoRedirect[]) =>
    listed.map((entry) =>
      Object.fromEntries(
        Object.entries(entry).filter(([member]) => !["type", "docId", "locale", "seq"].includes(member)),
      ),
    );
  const reserved = { reservedPaths: ["/admin"] };

  it.each([
    ["with", true],
    ["without", false],
  ] as const)(
    "are listed with the cause and the rule in the way, %s waitForDelivery, and are not in the file",
    async (_name, waitForDelivery) => {
      const { redirects, served, delivered, listed } = await domain(RULES, silentLogger, {
        ...reserved,
        waitForDelivery,
      });
      expectOk(await redirects.recordMoves(MOVES));
      for (const { id, to } of MOVES) served.set(id, to);
      expect(brief(expectOk(await redirects.listAuto(delivered)))).toEqual(EXPECTED);
      expectOk(await redirects.export("one", delivered));
      expect(listed()).toEqual([["/shop/*", "/news", "/five-old"]]);
    },
  );

  it("do not count as waiting, though their page is not delivered", async () => {
    const { redirects, delivered } = await domain(RULES, silentLogger, reserved);
    expectOk(await redirects.recordMoves(MOVES));
    expect(brief(expectOk(await redirects.listAuto(delivered)))).toEqual(
      EXPECTED.map((entry) => (entry.from === "/five-old" ? { ...entry, waiting: "not-delivered" } : entry)),
    );
  });

  it("are told from one that waits, whose page is still delivered at an address a rule redirects", async () => {
    const { redirects, served, delivered, ways } = await domain(RULES);
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/news", 1), moved("p1", "/news", "/b", 2)]));
    served.set("p1", "/news");
    expect(brief(expectOk(await redirects.listAuto(delivered)))).toEqual([
      { from: "/a", to: "/b", waiting: "target-redirected" },
      { from: "/news", to: "/b", leftOut: "rule-on-from", rule: "/news" },
    ]);
    served.set("p1", "/b");
    expect(await ways()).toEqual(["/shop/* /store", "/news /blog", "/a /b"]);
  });

  it("are told from one whose page is delivered at an earlier address no rule redirects", async () => {
    const { redirects, served, delivered, ways } = await domain(RULES);
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1), moved("p1", "/b", "/news", 2)]));
    served.set("p1", "/b");
    expect(brief(expectOk(await redirects.listAuto(delivered)))).toEqual([
      { from: "/a", to: "/news", leadsTo: "/b" },
      { from: "/b", to: "/news", leftOut: "rule-on-to", rule: "/news" },
    ]);
    expect(await ways()).toEqual(["/shop/* /store", "/news /blog", "/a /b"]);
  });

  it("are looked for with a turn for other requests in between", async () => {
    const { redirects } = await domain(
      Array.from({ length: 1000 }, (_, i) => ({ from: `/section-${i}/*`, to: "/x" })),
      silentLogger,
      { waitForDelivery: false },
    );
    expectOk(
      await redirects.recordMoves(
        Array.from({ length: 2000 }, (_, i) => moved(`p${i}`, `/section-old/${i}`, `/section-new/${i}`, i + 1)),
      ),
    );
    const reads: Array<() => Promise<Result<unknown, KestrelError>>> = [
      () => redirects.listAuto(),
      () => redirects.render(),
    ];
    for (const read of reads) {
      let answered = 0;
      const request = (): void => {
        answered += 1;
        next = setImmediate(request);
      };
      let next = setImmediate(request);
      expectOk(await read());
      clearImmediate(next);
      expect(answered).toBeGreaterThan(1);
    }
  });

  it("are logged in one line per cause", async () => {
    const lines: Array<[string, unknown]> = [];
    const { redirects } = await domain(
      RULES,
      { step() {}, info: (message, data) => void lines.push([message, data]), error() {} },
      { ...reserved, waitForDelivery: false },
    );
    expectOk(
      await redirects.recordMoves([
        ...MOVES,
        ...Array.from({ length: 30 }, (_, i) =>
          moved(`s${i}`, `/shop/${String(i).padStart(2, "0")}`, `/new-${i}`, 10 + i),
        ),
      ]),
    );
    expectOk(await redirects.export());
    expect(lines).toEqual([
      [
        "redirects/default: 1 automatic redirect(s) left out, because the old address contains a wildcard character",
        { count: 1, redirects: [{ from: "/a*b", to: "/one" }] },
      ],
      [
        "redirects/default: 1 automatic redirect(s) left out, because the old address is at a reserved path, which the server answers itself",
        { count: 1, redirects: [{ from: "/admin/x", to: "/two" }] },
      ],
      [
        "redirects/default: 31 automatic redirect(s) left out, because an editor rule redirects the old address",
        {
          count: 31,
          redirects: Array.from({ length: 20 }, (_, i) => ({
            from: `/shop/${String(i).padStart(2, "0")}`,
            to: `/new-${i}`,
            rule: "/shop/*",
          })),
        },
      ],
      [
        "redirects/default: 1 automatic redirect(s) left out, because an editor rule redirects the new address",
        { count: 1, redirects: [{ from: "/four-old", to: "/news", rule: "/news" }] },
      ],
    ]);
  });
});

const empty = z.object({}).strict();
const provider = (
  name: string,
  contract: ModuleDefinition["provides"][number],
  instance: () => unknown,
): ModuleDefinition => ({
  name,
  provides: [contract],
  requires: [],
  configSchema: empty,
  setup: async () => instance(),
});

function storing(name: string, writes: string): ModuleDefinition {
  return {
    name,
    provides: [],
    requires: [],
    configSchema: empty,
    setup: async () => ({}),
    steps: () => ({ deliveredPaths: async (ctx: Context) => ok({ ...ctx, deliveredPaths: async () => ok([]) }) }),
    describe: () => ({
      deliveredPaths: { effect: "read", summary: "Answers for the test", reads: [], writes: [writes] },
    }),
  };
}

interface Site {
  waitForDelivery?: boolean;
  pipelines: Record<string, string[]>;
  name?: string;
  writes?: string;
}

function inputOf(options: Site): BootInput {
  const modules: Record<string, ModuleDefinition> = {
    "./content": provider("content/default", CONTENT, () => contentWith([])),
    "./blobs": provider("blobstore/memory", BLOBSTORE, memoryBlobs),
    "./db": provider("persistence/memory", PERSISTENCE, createFakePersistence),
    "./delivery": storing(options.name ?? "delivery/static", options.writes ?? "deliveredPaths"),
    "./redirects": module,
  };
  const entries = Object.keys(modules).map((use) => ({
    use,
    config:
      use === "./redirects" && options.waitForDelivery !== undefined
        ? { waitForDelivery: options.waitForDelivery }
        : {},
  }));
  const pipelines = Object.entries(options.pipelines).map(([name, steps]) => definePipeline({ name, steps }));
  return { config: { modules: entries, triggers: [], http: null }, modules, pipelines, logger: silentLogger };
}

const booted = (options: Site): Promise<Kestrel> => boot(inputOf(options));

const found = (kestrel: Kestrel) =>
  kestrel.warnings.flatMap((warning) =>
    warning.code === "module-warning" && warning.module === "redirects/default" ? [warning] : [],
  );

describe("redirects/default: wiring of waitForDelivery", () => {
  const ASK = "delivery.deliveredPaths";

  it.each([
    [
      "redirects.export",
      { setRedirects: ["redirects.export"], refreshRedirects: [ASK, "redirects.skipCurrent", "redirects.export"] },
      "redirects.export in setRedirects",
    ],
    [
      "redirects.skipCurrent",
      { refreshRedirects: ["redirects.skipCurrent"], setRedirects: [ASK, "redirects.export"] },
      "redirects.skipCurrent in refreshRedirects",
    ],
    [
      "redirects.render",
      { renderRedirects: ["redirects.render"], setRedirects: [ASK, "redirects.export"] },
      "redirects.render in renderRedirects",
    ],
    [
      "redirects.listAuto",
      { listAutoRedirects: ["redirects.listAuto"], setRedirects: [ASK, "redirects.export"] },
      "redirects.listAuto in listAutoRedirects",
    ],
  ])(
    "refuses to boot when %s runs without the step in one pipeline, naming it, the cause and the fix",
    async (_step, pipelines, where) => {
      await expect(booted({ waitForDelivery: true, pipelines })).rejects.toThrow(
        `redirects/default: waitForDelivery is on, but no step in front of ${where} writes deliveredPaths, so it cannot tell which pages are delivered; run delivery.deliveredPaths, or another step that writes deliveredPaths, in front of it`,
      );
    },
  );

  it("refuses to boot when a pipeline runs the step and the setting is off", async () => {
    await expect(
      booted({ pipelines: { setRedirects: ["redirects.export"], refreshRedirects: [ASK, "redirects.export"] } }),
    ).rejects.toThrow(
      "redirects/default: a step in front of redirects.export in refreshRedirects writes deliveredPaths, but waitForDelivery is off, so automatic redirects to pages that are not delivered are published all the same; set waitForDelivery: true, or remove the step",
    );
  });

  it("boots without a word with the step in front of every list", async () => {
    const kestrel = await booted({
      waitForDelivery: true,
      pipelines: {
        moved: ["redirects.recordMoves", ASK, "redirects.export"],
        refreshRedirects: [ASK, "redirects.skipCurrent", "redirects.export"],
        renderRedirects: [ASK, "redirects.render"],
        listAutoRedirects: [ASK, "redirects.listAuto"],
      },
    });
    expect(kestrel.warnings).toEqual([]);
    await kestrel.stop();
  });

  it("warns about a step that writes the field in some runs only", async () => {
    const kestrel = await booted({
      waitForDelivery: true,
      writes: "deliveredPaths?",
      pipelines: { refreshRedirects: [ASK, "redirects.export"] },
    });
    expect(found(kestrel)).toMatchObject([
      {
        check: "redirects-delivered-paths",
        message:
          "waitForDelivery is on, but the steps in front of redirects.export in refreshRedirects write deliveredPaths in some runs only, and a run without it fails",
      },
    ]);
    await kestrel.stop();
  });

  it("warns on a site that delivers static files while the setting is off, and on no other", async () => {
    const pipelines = { moved: ["redirects.recordMoves", "redirects.export"] };
    const warned = await booted({ pipelines });
    expect(found(warned).map(({ check }) => check)).toEqual(["redirects-before-delivery"]);
    expect(found(warned)[0]?.message).toContain(
      "the old address of a moved page is redirected before delivery/static has stored the page at the new one, because waitForDelivery of redirects/default is off",
    );
    expect(found(warned)[0]?.hint).toContain(
      "set waitForDelivery: true in the config of redirects/default, run delivery.deliveredPaths in front of",
    );
    await warned.stop();
    expect((await checkBoot(inputOf({ pipelines }), { setup: "all" })).warnings).toMatchObject([
      { module: "redirects/default", check: "redirects-before-delivery" },
    ]);
    for (const options of [
      { pipelines, name: "delivery/other" },
      { pipelines: { setRedirects: ["redirects.export"] } },
      { pipelines: { moved: ["redirects.recordMoves"], listAutoRedirects: ["redirects.listAuto"] } },
    ]) {
      const silent = await booted(options);
      expect(found(silent)).toEqual([]);
      expect(silent.warnings).toEqual([]);
      await silent.stop();
    }
  });
});
