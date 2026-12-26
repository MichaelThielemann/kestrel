import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { modelOf, MOUNTED, stallingWithLock } from "./mounted.ts";
import { saveIn, startingProcess } from "./processes.ts";
import type { Move } from "../routes.ts";

/** What one process did: the ids of the posts it stored, how often a save was refused, the moves it announced and what it logged. */
export interface ProcessReport {
  stored: string[];
  refused: number;
  moves: Move[];
  log: string[];
}

const [file = "", name = "", count = "0", stalls = ""] = process.argv.slice(2);

const opened: PersistenceSqlite[] = [];
const stop = (): void => {
  process.stdout.write("stalled\n");
  process.kill(process.pid, "SIGSTOP");
};
const { started, log } = await startingProcess({ file, model: modelOf(["de", "en"]), config: MOUNTED, leaseMs: 1_000, ...(stalls === "stalls" ? { wrap: stallingWithLock(stop) } : {}) }, opened);
const p = await started;

const report: ProcessReport = { stored: [], refused: 0, moves: [], log: [] };
for (let i = 0; i < Number(count); i++) {
  let id = "";
  const save = () => saveIn(p, "posts", async () => (id = expectOk(await p.raw.create("posts", { slug: `${name}-${i}`, title: name, status: "published" })).id));
  for (let refused = await save(); refused !== null; refused = await save()) {
    if (refused.details?.reason !== "site-paths-building") throw new Error(refused.message);
    report.refused += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  report.stored.push(id);
}
expectOk(await p.paths.planRebuild());
expectOk(await p.paths.resume());
await p.paths.end();
for (const db of opened) db.close();
process.stdout.write(`${JSON.stringify({ ...report, moves: p.emitted.flat(), log: log.map(({ message }) => message) })}\n`);
