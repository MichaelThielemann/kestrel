import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { CronDeath } from "./cronProcess.fixture.ts";
import { bootSite, type InboxItem } from "./__fixtures__/site.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const CRON = fileURLToPath(new URL("./cronProcess.fixture.ts", import.meta.url));
const START = 1_800_000_000_000;
const MINUTE = 60_000;
const DUE = START + 2 * MINUTE;
const CLAIM_OVER = DUE + 10 * MINUTE + 1;

const dirs: string[] = [];

interface Pass {
  emitted: number;
  late: number;
  failed: unknown[];
  missed: { emitted: number; failed: unknown[] };
}

interface Ended {
  signal: NodeJS.Signals | null;
  errors: string;
  report: { passes: Pass[]; raised: string[] } | null;
}

function cron(file: string, at: number, death: CronDeath = "never", ready = "", barrier = ""): Promise<Ended> {
  const child = spawn(process.execPath, ["--no-warnings", CRON, file, String(at), death, ready, barrier], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let [output, errors] = ["", ""];
  child.stdout.on("data", (data: Buffer) => {
    output += data.toString();
  });
  child.stderr.on("data", (data: Buffer) => {
    errors += data.toString();
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (_code, signal) =>
      resolve({
        signal,
        errors,
        report: output === "" ? null : boundaryCast<Ended["report"]>(JSON.parse(output), "json"),
      }),
    );
  });
}

async function planned(count: number): Promise<{ file: string; dir: string; plans: string[] }> {
  const dir = tempDir("kestrel-missed-processes-");
  dirs.push(dir);
  const file = join(dir, "site.db");
  const site = await bootSite(module, { file });
  await site.addUser("edda", ["editor"]);
  const plans: string[] = [];
  for (let i = 0; i < count; i++) {
    const page = await site.addPage("edda");
    plans.push(await site.plan("edda", page, START + MINUTE + i));
    expect((await site.run("updatePage", "edda", { params: { id: page }, body: { title: "" } })).status).toBe(200);
  }
  await site.kestrel.stop();
  return { file, dir, plans };
}

async function messages(file: string): Promise<InboxItem[]> {
  const site = await bootSite(module, { file });
  const items = await site.inbox("edda");
  await site.kestrel.stop();
  return items;
}

const dates = vi.useFakeTimers({ toFake: ["Date"], now: START });

afterEach(() => {
  dates.setSystemTime(START);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a missed schedule and processes that end", () => {
  it.each<[CronDeath, number]>([
    ["marked", 0],
    ["claimed", 0],
    ["delivered", 1],
  ])("gives one message when the process ends once it is %s", async (death, before) => {
    const { file, plans } = await planned(1);
    expect(await cron(file, DUE, death)).toMatchObject({ signal: "SIGKILL", report: null });
    expect(await messages(file)).toHaveLength(before);
    const next = await cron(file, CLAIM_OVER);
    expect(next.errors).toBe("");
    expect(next.report).toEqual({
      passes: [
        { emitted: 0, late: 0, failed: [], missed: { emitted: 1, failed: [] } },
        { emitted: 0, late: 0, failed: [], missed: { emitted: 0, failed: [] } },
      ],
      raised: plans,
    });
    expect(await messages(file)).toHaveLength(1);
  });

  it("is reported by one of two processes that run on one database file at the same time", async () => {
    const { file, dir, plans } = await planned(8);
    const go = join(dir, "go");
    const ready = [join(dir, "first"), join(dir, "second")];
    const running = ready.map((mark) => cron(file, DUE, "never", mark, go));
    await vi.waitFor(() => expect(ready.map((mark) => existsSync(mark))).toEqual([true, true]), {
      timeout: 20_000,
      interval: 5,
    });
    writeFileSync(go, "");
    const ended = await Promise.all(running);
    expect(ended.map(({ errors }) => errors)).toEqual(["", ""]);
    const passes = ended.flatMap(({ report }) => report?.passes ?? []);
    expect(passes.flatMap((pass) => [...pass.failed, ...pass.missed.failed])).toEqual([]);
    expect(ended.flatMap(({ report }) => report?.raised ?? []).sort()).toEqual([...plans].sort());
    expect(await messages(file)).toHaveLength(plans.length);
  });
}, 60_000);
