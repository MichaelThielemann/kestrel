import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createRedirects, PATHS, TARGETS, type Move } from "./impl.ts";

const BY_KIND = declaredIndexName(PATHS, ["kind"]);
const CONFIG = { type: "redirects", field: "rules", prefix: "", key: "redirects.json", reservedPaths: [] };

let probe: PlanProbe;
beforeEach(() => {
  probe = probePlans();
});
afterEach(() => probe.stop());

function movesOf(live: number, moved: number): Move[] {
  const moves: Move[] = [];
  for (let i = 0; i < live; i++)
    moves.push({
      type: "pages",
      id: `p${i}`,
      locale: "de",
      from: null,
      to: `/page-${String(i).padStart(4, "0")}`,
      seq: 1,
    });
  for (let i = 0; i < moved; i++)
    moves.push({
      type: "pages",
      id: `p${i}`,
      locale: "de",
      from: `/page-${String(i).padStart(4, "0")}`,
      to: `/new-${String(i).padStart(4, "0")}`,
      seq: 2,
    });
  return moves;
}

const unused = () => Promise.reject(new Error("not needed"));
const CONTENT: Content = {
  model: () => ({ types: {} }),
  validate: () => ({ ok: true, data: {} }),
  get: async () => ok({ id: "redirects", createdAt: 1, updatedAt: 1, rules: [] }),
  list: unused,
  create: unused,
  set: unused,
  update: unused,
  remove: unused,
  removeTranslation: unused,
};
const BLOBS: Blobstore = {
  put: async () => ok(),
  get: async () => ok(null),
  remove: async () => ok(),
  move: async () => ok(),
  list: async () => ok([]),
};

async function filled(live: number, moved: number) {
  const read = { rows: 0, calls: 0 };
  const count = (collection: string, rows: number): void => {
    if (collection !== PATHS && collection !== TARGETS) return;
    read.calls += 1;
    read.rows += rows;
  };
  const db: Persistence = new Proxy<Persistence>(probe.db, {
    get(target, name, receiver) {
      if (name === "findOne") {
        return async (...args: Parameters<Persistence["findOne"]>) => {
          count(args[0], 1);
          return target.findOne(...args);
        };
      }
      if (name === "findMany") {
        return async (...args: Parameters<Persistence["findMany"]>) => {
          const page = await target.findMany(...args);
          if (page.ok) count(args[0], page.value.items.length);
          return page;
        };
      }
      return Reflect.get(target, name, receiver) as unknown;
    },
  });
  const redirects = await createRedirects(CONFIG, { content: CONTENT, blobs: BLOBS, db, logger: silentLogger });
  expectOk(await redirects.recordMoves(movesOf(live, moved)));
  read.rows = 0;
  read.calls = 0;
  probe.reset();
  return { redirects, read };
}

describe("redirects/default reads for an export", () => {
  it("reads the redirects and their targets, not the paths that are in use", async () => {
    const { redirects, read } = await filled(700, 3);
    expect(expectOk(await redirects.export()).rules).toBe(3);
    expect(read).toEqual({ rows: 6, calls: 2 });
  });

  it("reads the targets of a page of redirects in one query and lists every redirect", async () => {
    const { redirects, read } = await filled(450, 450);
    const listed = expectOk(await redirects.listAuto());
    expect(listed.map(({ from, to }) => [from, to])).toEqual(
      Array.from({ length: 450 }, (_, i) => [
        `/page-${String(i).padStart(4, "0")}`,
        `/new-${String(i).padStart(4, "0")}`,
      ]),
    );
    expect(read).toEqual({ rows: 900, calls: 6 });
  });

  it("finds the redirects through the index on the kind", async () => {
    const { redirects } = await filled(450, 450);
    expectOk(await redirects.export());
    for (const statement of probe.serving(PATHS, "SELECT", '"kind" =')) expect(statement.indexes).toEqual([BY_KIND]);
  });
});
