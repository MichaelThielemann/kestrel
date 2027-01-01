import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { bootSite, type Site, type SiteOptions } from "./__fixtures__/site.ts";
import { SCHEDULES } from "./impl.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const CHILD = fileURLToPath(new URL("./replan.fixture.ts", import.meta.url));
const DAY = 86_400_000;

const sites: Site[] = [];
const dirs: string[] = [];

async function site(options: SiteOptions = {}): Promise<Site> {
  const booted = await bootSite(module, options);
  sites.push(booted);
  return booted;
}

afterEach(async () => {
  for (const booted of sites.splice(0)) await booted.kestrel.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function plannedTimes(s: Site, page: string): Promise<number[]> {
  const res = await s.run("pageWorkflow", "owner", { params: { id: page } });
  expect(res.status).toBe(200);
  return boundaryCast<{ schedules: { at: number }[] }>(res.result, "json").schedules.map(({ at }) => at);
}

type Fault = "createOne refused" | "createOne lost" | "deleteMany refused" | "deleteMany lost" | "commit refused";

describe("planning a transition again", () => {
  it.each<Fault>(["createOne refused", "createOne lost", "deleteMany refused", "deleteMany lost", "commit refused"])(
    "keeps the earlier plan and no other one after a %s",
    async (fault) => {
      let armed = false;
      const [call, outcome] = fault.split(" ");
      const s = await site({
        tampering: {
          persistence: (db) => {
            for (const name of ["createOne", "deleteMany"] as const) {
              const original = boundaryCast<(...args: unknown[]) => Promise<unknown>>(db[name].bind(db), "host");
              Reflect.set(db, name, async (...args: unknown[]) => {
                if (!armed || call !== name || args[0] !== SCHEDULES) return original(...args);
                if (outcome === "lost") await original(...args);
                return err(failure("TRANSIENT", "disk I/O error"));
              });
            }
          },
          refuseCommit: () => armed && call === "commit",
        },
      });
      const page = await s.addPage("owner");
      const first = Date.now() + DAY;
      await s.plan("owner", page, first);
      armed = true;
      const res = await s.run("planPagePublish", "owner", { params: { id: page }, body: { at: first + DAY } });
      armed = false;
      expect(res.status).toBe(503);
      expect(await plannedTimes(s, page)).toEqual([first]);
    },
  );

  it("leaves one plan when a second process plans while the first has not committed", async () => {
    const dir = tempDir("kestrel-replan-processes-");
    dirs.push(dir);
    const file = join(dir, "site.db");
    const signals = join(dir, "child");
    const later = Date.now() + 2 * DAY;
    const interleave: { run?: () => Promise<void> } = {};
    const s = await site({
      file,
      shared: true,
      tampering: {
        persistence: (db) => {
          const createOne = db.createOne.bind(db);
          db.createOne = boundaryCast<Persistence["createOne"]>(async (...args: Parameters<typeof createOne>) => {
            if (args[0] === SCHEDULES) await interleave.run?.();
            return createOne(...args);
          }, "host");
        },
      },
    });
    const page = await s.addPage("owner");
    const child = spawn(process.execPath, ["--no-warnings", CHILD, file, page, String(later), signals], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (data: Buffer) => {
      errors += data.toString();
    });
    const ended = new Promise<number | null>((resolve) => child.on("close", resolve));
    const signalled = async (name: string) => {
      while (!existsSync(`${signals}.${name}`) && child.exitCode === null)
        await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await signalled("ready");
    interleave.run = async () => {
      writeFileSync(`${signals}.go`, "");
      await signalled("planning");
      await new Promise((resolve) => setTimeout(resolve, 500));
    };
    await s.plan("owner", page, later - DAY);
    expect(await ended, errors).toBe(0);
    expect(await plannedTimes(s, page)).toEqual([later]);
  }, 30_000);
});
